import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useDelegatedApprovals } from "@rakazo/chat-ui/delegated-approvals";
import { useReplyChain } from "@rakazo/chat-ui/reply-chain";
import type {
  AgentSkillCatalogEntry,
  Bot,
  BotHoldingSummary,
  BotHoldingWaitKind,
  BotSection,
  BotT3Session,
  ComputerReleaseReason,
  ComputerStatus,
  Connection,
  ConnectionCatalogItem,
  DelegatedApproval,
  Group,
  HoldingActivity,
  HoldingListItem,
  Me,
  MessageReaction,
  ProductEvent,
  RemovedBotSection,
  Routine,
  ScratchpadItem,
  SearchHit,
  Space,
  SpaceMemoryConfig,
  T3SessionRef,
  TaughtSkill,
  ThreadMessage,
  ThreadSnapshot,
  VoiceStatus,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  BOT_CHAT_PROFILE_FIELDS,
  computerStateRequiresRecovery,
  currentComputerStatus,
  DelegatedApprovalAction,
  isReadAloudConflict,
  parseT3SessionLink,
  t3SessionLink,
} from "@rakazo/contracts";
import type {
  AnnouncementEvent,
  BotCreationReceipt,
  ComposerMention,
  MemoryCleanupObservation,
  PeerReceiptTarget,
  SubagentSelection,
} from "@rakazo/core";
import {
  applyThreadClearReceipt,
  applyThreadRunCancellations,
  buildComposerMentionOptions,
  createComputerHeartbeat,
  createGroupSettingsSave,
  cronFromPreset,
  findSubagent,
  formatMessageTime,
  hasNewThreadWork,
  holdingProgress,
  inferAttachmentMimeType,
  isActive,
  isApprovalAskBlock,
  isOneShotRoutineCrons,
  isRunTerminalEvent,
  isServerUnreachable,
  latestAnswerableAskMessageId,
  memberAccessDenied,
  memberComputerAccessDenied,
  nativeRoutineTriggerInputs,
  nestRosterByParent,
  observeMemoryCleanup,
  parseModelOptionKey,
  parseRoutineDateTime,
  peerReceiptReplyTimes,
  reconcileWebsiteLoginAnswer,
  reorderBotTo,
  replyableSubagent,
  resolveComposerSendPlan,
  routineCronPresets,
  runThreadSubscription,
  searchHitThreadTarget,
  selectBotSkills,
  selectRunStatus,
  shouldResetHistoryAfterClear,
  speechFromBlocks,
  subagentReplyIssue,
  threadClearCancelledRunIds,
  USAGE_COMMAND,
  userVisibleMessages,
  withLiveStreamingProgress,
  withoutPeerReceipts,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import {
  BotAvatar,
  Button,
  buttonVariants,
  CogineBotWordmark,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  GroupAvatar,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
  Box,
  Check,
  ChevronDown,
  ChevronsUpDown,
  Folder,
  Gauge,
  House,
  Keyboard,
  Layers,
  LayoutGrid,
  ListTodo,
  LogOut,
  Maximize2,
  Menu,
  MessageSquare,
  MessagesSquare,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Search,
  Settings,
  SquareKanban,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  UserRound,
  Users,
  Workflow,
  X,
} from "lucide-react";
import type { CSSProperties, MutableRefObject } from "react";
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { BotPackageSkills, BotPackageTools } from "../components/BotPackageTools";
import { ComputerMaintenanceActions } from "../components/ComputerMaintenanceActions";
import {
  ComputersUnavailableHint,
  computersAreUnavailable,
} from "../components/ComputersUnavailableHint";
import { ComputerUpdateProgress } from "../components/ComputerUpdateProgress";
import { CallCard } from "../components/call/CallCard";
import { ComputerActiveLimit } from "../components/computer/ComputerActiveLimit";
import { ComputerStorageButton } from "../components/computer/ComputerStorage";
import type { WorkspaceHandle } from "../components/computer/ComputerWorkspace";
import { ComputerWorkspace } from "../components/computer/ComputerWorkspace";
import { FilesApp } from "../components/computer/FilesApp";
import { WorkspaceSaveStatus } from "../components/computer/WorkspaceSaveStatus";
import { DeploymentTransferTools } from "../components/DeploymentTransfer";
import { lazyOverlay } from "../components/ErrorBoundary";
import { LoadFailureNotice } from "../components/LoadFailureNotice";
import { PagesList } from "../components/pages/PagesList";
import { PageViewHost } from "../components/pages/PageViewHost";
import { TeachCaptureOverlay } from "../components/teach/TeachCaptureOverlay";
import { TeachComputerOverlayControl } from "../components/teach/TeachComputerOverlay";
import { TeachRecordingChrome, TeachStopButton } from "../components/teach/TeachRecordingChrome";
import { readActivityMode, writeActivityMode } from "../lib/activity-mode";
import type { ArtifactTarget } from "../lib/artifact-open";
import { authClient } from "../lib/auth";
import { isRecoverableReadError, takeInitialBootstrap } from "../lib/bootstrap";
import { readBotMessagesPreference, writeBotMessagesPreference } from "../lib/bot-chat-preferences";
import { readBotsSidebarCollapsed, writeBotsSidebarCollapsed } from "../lib/bots-sidebar-pref";
import {
  deliverBrowserNotification as deliverNativeBrowserNotification,
  requestBrowserNotificationPermission,
  shouldNotifyBrowser,
} from "../lib/browser-notifications";
import { getSnapshot as getCallSnapshot, startCall, useCallSession } from "../lib/call-session";
import { newClientId } from "../lib/client-id";
import {
  clearComposerDrafts,
  consumeSubmittedComposerDraft,
  insertEmptyComposerDraft,
  makeComposerDraftKey,
  moveComposerDraft,
  readComposerDraft,
  writeComposerDraft,
} from "../lib/composer-draft";
import {
  cancelPreparedRejectedComposerDraft,
  discardRejectedComposerDraft,
  prepareRejectedComposerDraft,
  rememberVerifiedComposerRecoveryTarget,
  restoreRejectedComposerDraft,
} from "../lib/composer-rejected-draft";
import { composerSendAttempts, composerSendSignature } from "../lib/composer-send-attempt";
import {
  embeddableScreenUrl,
  isControlScreen,
  loadComputerScreen,
  screenIframeSandbox,
} from "../lib/computer-screen";
import { publishComputerCommand } from "../lib/computer-workspace";
import { conversationMessages } from "../lib/conversation-messages";
import { desktopBridge, windowChromeKind } from "../lib/desktop";
import {
  calculateDesktopWorkspaceLayout,
  MIN_CHAT_WIDTH,
  useDesktopWorkspaceLayout,
} from "../lib/desktop-workspace-layout";
import { useGroupPeerReplies } from "../lib/group-peer-replies";
import { syncSavedGroupSnapshot } from "../lib/group-settings-state";
import { formatHoldingNextTime, formatHoldingSummaryLine } from "../lib/holding-summary";
import { localTimezone } from "../lib/local-timezone";
import { MemberToolGrant } from "../lib/member-tools";
import { groupCreationIntent, newChatDraft } from "../lib/new-chat";
import { hideNotificationDetails } from "../lib/notification-privacy";
import { projectPageCards } from "../lib/page-cards";
import type { PageSession } from "../lib/pages";
import { PAGE_PARAM, PagesProvider, usePagesForChat } from "../lib/pages";
import { readFileAsBase64, revokePendingAttachmentPreviews } from "../lib/pending-attachments";
import { markAfterPaint, markOnce } from "../lib/performance";
import {
  consumePreloadRecoverySnapshot,
  registerPreloadRecoverySnapshot,
} from "../lib/preload-recovery-state";
import { formatRelativeTime } from "../lib/relative-time";
import { getResponseStreamingEnabled, subscribeResponseStreaming } from "../lib/response-streaming";
import type { Panel, RightPanelState } from "../lib/right-panel-state";
import {
  readRightPanelState,
  rightPanelStorageKey,
  writeRightPanelState,
} from "../lib/right-panel-state";
import {
  clearSpaceSelection,
  createSpaceRpc,
  currentRpcSessionGeneration,
  currentSpaceSelectionGeneration,
  rememberImplicitRpcSpace,
  rpc,
  selectedSpaceId,
  selectSpace,
  subscribeMemberToolDenial,
} from "../lib/rpc";
import { readSeenRunErrorIds, rememberSeenRunErrorId } from "../lib/run-error-storage";
import { useRunStatusLabel } from "../lib/run-status-label";
import { sharedInflight } from "../lib/shared-inflight";
import {
  activeThreadRuns,
  applyThreadSendReceipt,
  clearActiveThreadRuns,
  computerPanelNeedsMaintenance,
  computerPanelNeedsScreen,
  computerTakeoverBlocked,
  isComputerStatusEvent,
  isThreadSnapshotEvent,
  prependThreadMessagePage,
  protectThreadMessagePage,
  reconcileRefreshedThread,
  reduceComputerStatus,
  reduceThreadSnapshot,
  threadRunError,
  userHoldsComputerControl,
} from "../lib/thread-events";
import { readThreadSnapshot } from "../lib/thread-snapshot-request";
import { getToolActivityEnabled, subscribeToolActivity } from "../lib/tool-activity-preference";
import { transcriptCanSnapAfterFrame, transcriptIsNearEnd } from "../lib/transcript-scroll";
import { speaker } from "../lib/tts";
import { useAccountTimezone } from "../lib/use-account-timezone";
import { useBotCreation, useBotCreationEditor } from "../lib/use-bot-creation";
import { useComposerDraft } from "../lib/use-composer-draft";
import { useReplyAnnouncements } from "../lib/use-reply-announcements";
import { useSidebarAnnouncements } from "../lib/use-sidebar-announcements";
import { errorText } from "../lib/user-error";
import {
  BOOTSTRAP_RETRY_MS,
  PANEL_POLL_ACTIVE_MS,
  ROSTER_POLL_ACTIVE_MS,
  scheduleAdaptivePoll,
} from "../lib/visibility-poll";
import { ActivityList } from "./ActivityList";
import type { ContextMenuPosition } from "./BotContextMenu";
import { GroupSettings, memberName } from "./GroupPanel";
import { HostComputerPrompt } from "./HostComputerPrompt";
import { PeerMessagesPanel } from "./PeerMessagesPanel";
import type { IntegrationView } from "./PluginsOverlay";
import { ResizableSidePanel } from "./ResizableSidePanel";
import type { RoutineDraftState } from "./RoutineEditor";
import {
  draftFromRoutine,
  emptyRoutineDraft,
  RoutineEditor,
  RoutineListHeader,
  RoutineListRow,
  routineNeedsOneShotArm,
} from "./RoutineEditor";
import type { SettingsSection } from "./SettingsOverlay";
import { SpaceSearchResults } from "./SpaceSearch";
import { BotSettings, CreateBotForm } from "./shell/bot-panel";
import type { PendingAttachment } from "./shell/Composer";
import { Composer } from "./shell/Composer";
import { ComputerReleaseActions } from "./shell/ComputerReleaseActions";
import { ChatRecipients } from "./shell/chat-recipients";
import { CommandPalette, isCommandPaletteHotkey } from "./shell/command-palette";
import { ConversationRow } from "./shell/conversation-row";
import {
  ClearConversationDialog,
  DeleteBotDialog,
  DeleteItemDialog,
  NewSpaceDialog,
  RenameSpaceDialog,
} from "./shell/dialogs";
import { GroupTitle } from "./shell/group-title";
import { HoldingProgressCard, useHoldingProgressView } from "./shell/holding-progress";
import { InlineSectionName } from "./shell/inline-section-name";
import { FALLBACK_BOT_COLOR, previewMessageText } from "./shell/MessageView";
import { OnHandPanel } from "./shell/on-hand";
import type { AddRoutine } from "./shell/RoutineOfferCard";
import type { SubagentDetails } from "./shell/SubagentCard";
import { SubagentPanel } from "./shell/SubagentCard";
import { SidebarSectionHeader } from "./shell/sidebar-section-header";
import {
  collapsedRosterParentsStorageKey,
  collapsedSidebarSectionsStorageKey,
  readCollapsedRosterParents,
  readCollapsedSidebarSections,
  toggleCollapsedIdSet,
} from "./shell/sidebar-storage";
import {
  commitSpaceRename,
  restoreSidebarSectionOrder,
  sidebarGroupsForSpaces,
} from "./shell/space-sidebar";
import { Transcript } from "./shell/Transcript";
import { useContextPress } from "./shell/use-context-press";
import { T3SessionPanel } from "./T3SessionPanel";
import { WindowChrome } from "./WindowChrome";

export { Composer } from "./shell/Composer";

type SidebarChatTarget = {
  kind: "bot" | "group";
  chat: Pick<Bot, "id" | "spaceId" | "sectionId" | "pinned">;
};

const BotContextMenu = lazyOverlay(() =>
  import("./BotContextMenu").then((module) => module.BotContextMenu),
);

const SettingsOverlay = lazyOverlay(() =>
  import("./SettingsOverlay").then((module) => module.SettingsOverlay),
);

type PendingBrowserNotification = {
  event: Pick<ProductEvent, "id" | "type" | "threadId" | "botId" | "payload">;
  botId: string;
  botName: string;
  groupNotification: boolean;
};

/** Bound Settings leave so a hung voice status refresh cannot block dismissal. */
const VOICE_STATUS_REFRESH_TIMEOUT_MS = 10_000;
const NO_SKILL_IDS: readonly string[] = [];

const MOBILE_SIDEBAR_SWIPE_EDGE_PX = 32;

const MOBILE_SIDEBAR_SWIPE_DISTANCE_PX = 56;

function voiceStatusRefreshTimeout(): Promise<never> {
  return new Promise((_, reject) => {
    AbortSignal.timeout(VOICE_STATUS_REFRESH_TIMEOUT_MS).addEventListener("abort", () => {
      reject(new DOMException("Voice status refresh timed out", "TimeoutError"));
    });
  });
}

export function ShellPage() {
  const { t } = useLingui();
  const [showBotMessages, setShowBotMessages] = useState(readBotMessagesPreference);
  const { botId, groupId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // Mirrors searchParams for effects that only need to read it once on run,
  // not re-run on every unrelated query-param change (e.g. the SSE subscribe
  // effect below, which should only restart when the active bot changes).
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const [groups, setGroups] = useState<Group[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [holdingSummaries, setHoldingSummaries] = useState<Record<string, BotHoldingSummary>>({});
  const holdingSummaryEpochRef = useRef(0);
  const refreshHoldingSummaries = useCallback(async () => {
    const fn = rpc.bots?.holdingSummary;
    if (typeof fn !== "function") return;
    const epoch = ++holdingSummaryEpochRef.current;
    try {
      const summaries = await fn();
      if (epoch !== holdingSummaryEpochRef.current) return;
      const next: Record<string, BotHoldingSummary> = {};
      for (const summary of summaries) {
        next[summary.botId] = summary;
      }
      setHoldingSummaries(next);
    } catch {
      // Advisory summary; keep prior state on transient network failure.
    }
  }, []);
  const formatBotHoldingSummary = useCallback(
    (summary: BotHoldingSummary | undefined) =>
      summary?.ownerAttentionTitle
        ? t`Needs you: ${summary.ownerAttentionTitle}`
        : (formatHoldingSummaryLine(summary, {
            stuck: (title) => t`Stuck: ${title}`,
            holding: (count) => t`${count} on hand`,
            next: (time) => t`next ${time}`,
            waitKind: (kind: BotHoldingWaitKind) =>
              kind === "t3_thread"
                ? t`T3`
                : kind === "owner"
                  ? t`Owner`
                  : kind === "teammate"
                    ? t`Teammate`
                    : t`Running`,
          }) ??
          (summary?.standingNextWakeAt
            ? t`On standby · ${formatHoldingNextTime(summary.standingNextWakeAt)}`
            : null)),
    [t],
  );
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const botOrderEpochRef = useRef(0);
  const pendingBotOrderRef = useRef<string[] | null>(null);
  const pendingBotOrderAnnouncement = useRef<((success: boolean) => void) | null>(null);
  const savingBotOrderRef = useRef(false);
  const [botOrderStatus, setBotOrderStatus] = useState<"saving" | "unconfirmed" | null>(null);
  const [botSections, setBotSections] = useState<BotSection[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [archivedBots, setArchivedBots] = useState<Bot[]>([]);
  const [archivedGroups, setArchivedGroups] = useState<Group[]>([]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [collapsedSidebarSections, setCollapsedSidebarSections] = useState(() => new Set<string>());
  const [collapsedRosterParents, setCollapsedRosterParents] = useState(() => new Set<string>());

  useEffect(() => {
    setCollapsedSidebarSections(readCollapsedSidebarSections(userId));
    setCollapsedRosterParents(readCollapsedRosterParents(userId));
  }, [userId]);
  useEffect(() => {
    setBotsSidebarCollapsed(readBotsSidebarCollapsed(userId));
  }, [userId]);
  const [query, setQuery] = useState("");
  const [sidebarSearchFocused, setSidebarSearchFocused] = useState(false);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const botTranscriptCache = useRef<{
    owner: string;
    threads: Map<string, Pick<ThreadSnapshot, "threadId" | "messages"> | { invalidated: true }>;
  } | null>(null);
  const streamResponses = useSyncExternalStore(
    subscribeResponseStreaming,
    getResponseStreamingEnabled,
    () => false,
  );
  const streamResponsesRef = useRef(streamResponses);
  streamResponsesRef.current = streamResponses;
  const showToolActivity = useSyncExternalStore(
    subscribeToolActivity,
    getToolActivityEnabled,
    () => true,
  );
  const [pendingSendScope, setPendingSendScope] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [memoryCleanupNotices, setMemoryCleanupNotices] = useState<
    Record<string, { message: string; provisional: boolean }>
  >({});
  const dismissedMemoryCleanupNotices = useRef(new Set<string>());
  const [pendingMemoryCleanupClears, setPendingMemoryCleanupClears] = useState(new Set<string>());
  const [imageSendRefusal, setImageSendRefusal] = useState<{
    draftKey: string;
    version: number;
    revision: number;
    status: "unsupported" | "unknown";
    botId?: string;
  }>();
  const [attachmentNotice, setAttachmentNotice] = useState<{
    scopeKey: string;
    text: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [requestedPanel, setPanelState] = useState<Panel>(null);
  const [restoredOnHand, setRestoredOnHand] = useState(false);
  const [t3Session, setT3Session] = useState<{
    scope: string;
    session: T3SessionRef;
    openCount: number;
  }>();
  const [restoredPanelKey, setRestoredPanelKey] = useState<string | null>(null);
  const panelStorageKeyRef = useRef<string | null>(null);
  const observedPanelKey = useRef<string | null>(null);
  const explicitPanelTarget = useRef<string | null>(null);
  const pendingPanelRestore = useRef<RightPanelState | null>(null);
  const pendingExplicitPanel = useRef(false);
  const panelSearch = useRef({ searchParams, setSearchParams });
  panelSearch.current = { searchParams, setSearchParams };
  const [peerSelection, setPeerConversation] = useState<
    (PeerReceiptTarget & { botId: string; scope: string }) | null
  >(null);
  const [helperSelection, setHelperSelection] = useState<
    (SubagentSelection & { activation: symbol }) | null
  >(null);
  const peerTrigger = useRef<HTMLButtonElement | null>(null);
  const peerReadingPosition = useRef<{
    viewport: HTMLDivElement;
    top: number;
    restore: boolean;
    scope: string;
  } | null>(null);
  const invalidatePeerReadingPosition = useCallback(() => {
    if (peerReadingPosition.current) peerReadingPosition.current.restore = false;
  }, []);
  const closeConversationPanel = useCallback(() => {
    const trigger = peerTrigger.current;
    setHelperSelection(null);
    setPeerConversation(null);
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  }, []);
  const peerFullPageRef = useRef(false);
  const hadPeerFullPage = useRef(false);
  const [computerOpen, setComputerOpen] = useState(false);
  const [showComputerChat, setShowComputerChat] = useState(false);
  const chatColumn = useRef<HTMLElement>(null);
  const revealChatPanel = useCallback(() => {
    // A late panel update must not interrupt typing into the remote desktop.
    if (
      chatColumn.current?.hasAttribute("data-beside-computer") &&
      document.activeElement?.tagName !== "IFRAME"
    )
      setComputerOpen(false);
  }, []);
  const setPanel = useCallback(
    (next: Panel | ((current: Panel) => Panel)) => {
      if (next) revealChatPanel();
      setHelperSelection(null);
      setPeerConversation(null);
      // A user navigation wins over a saved routine still waiting for its list.
      pendingPanelRestore.current = null;
      pendingExplicitPanel.current = panelStorageKeyRef.current === null;
      setRestoredPanelKey(panelStorageKeyRef.current);
      setRestoredOnHand(false);
      setPanelState(next);
      const currentSearch = panelSearch.current;
      if (currentSearch.searchParams.has("routine")) {
        const params = new URLSearchParams(currentSearch.searchParams);
        params.delete("routine");
        currentSearch.setSearchParams(params, { replace: true });
      }
    },
    [revealChatPanel],
  );
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesBotId, setRoutinesBotId] = useState<string | null>(null);
  const [taughtSkills, setTaughtSkills] = useState<TaughtSkill[]>([]);
  const [taughtSkillsBotId, setTaughtSkillsBotId] = useState<string | null>(null);
  const [agentSkills, setAgentSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [mentionRoutines, setMentionRoutines] = useState<Array<Routine & { botName?: string }>>([]);
  const [mentionConnectors, setMentionConnectors] = useState<
    Array<{
      id: string;
      name: string;
      authStatus: "connected" | "needs_auth";
      connectionId?: string;
    }>
  >([]);
  const [teachBusy, setTeachBusy] = useState(false);
  const [computer, setComputer] = useState<ComputerStatus | null>(null);
  const computerRef = useRef<ComputerStatus | null>(null);
  const memberControlRead = useRef(0);
  const threadRefreshEpoch = useRef(0);
  const groupRefreshEpoch = useRef(0);
  const savedGroupUpdates = useRef(new Map<string, Group>());
  const botsRefreshEpoch = useRef(0);
  const botsRefreshApplied = useRef(0);
  const archivedBotsRefreshEpoch = useRef(0);
  const botsRefreshInFlight = useRef(0);
  // A very fast run can finish over SSE while its threads.send response is still
  // returning. Do not let that late receipt resurrect terminal work as queued.
  const terminalRunReceipts = useRef(new Set<string>());
  const terminalRunReceiptBatches = useRef<string[][]>([]);
  function rememberTerminalRunIds(ids: readonly string[]) {
    if (!ids.length || ids.every((id) => terminalRunReceipts.current.has(id))) return;
    // An atomic clear must not evict IDs from its own cancellation list.
    terminalRunReceiptBatches.current = [
      ...terminalRunReceiptBatches.current.slice(-99),
      [...new Set(ids)],
    ];
    terminalRunReceipts.current = new Set(terminalRunReceiptBatches.current.flat());
  }

  const replyEventObserver = useRef<(event: AnnouncementEvent) => void>(() => {});
  const refreshDelegatedApprovals = useRef<() => void>(() => {});
  // Last-known computer/screen per bot, so switching back to an already-seen
  // bot paints its computer pane instantly instead of blanking it while the
  // thread + screen RPCs round-trip again (see refreshThread / refreshComputerScreen).
  const computerCacheRef = useRef(
    new Map<string, { computer: ComputerStatus | null; screenUrl: string | null }>(),
  );
  // Caps computerCacheRef so a long session that opens many distinct bots
  // over time doesn't accumulate one entry per bot forever. Re-inserting on
  // every update keeps Map iteration order as least-recently-used first, so
  // eviction drops the bot that's been out of view longest.
  const COMPUTER_CACHE_LIMIT = 20;

  function cacheComputerFor(
    botId: string,
    patch: Partial<{ computer: ComputerStatus | null; screenUrl: string | null }>,
  ) {
    if (botsRef.current.find((bot) => bot.id === botId)?.chatAccess?.kind === "member") return;
    const cache = computerCacheRef.current;
    const prev = cache.get(botId) ?? { computer: null, screenUrl: null };
    cache.delete(botId);
    cache.set(botId, {
      ...prev,
      ...patch,
      ...(patch.computer ? { computer: currentComputerStatus(patch.computer) } : {}),
    });
    if (cache.size > COMPUTER_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  const pendingMemoryCleanupEvents = useRef(
    new Map<
      string,
      {
        scope: string | null;
        owner: string;
        seq: number;
        payload: ProductEvent["payload"];
        clear?: ProductEvent;
        cancelledRunIds?: string[];
      }
    >(),
  );
  const pendingClearReceipts = useRef(
    new Map<
      string,
      {
        botId?: string;
        groupId?: string;
        receipt: MemoryCleanupObservation & {
          clearEventSeq: number;
          cancelledRunIds?: string[];
        };
      }
    >(),
  );

  function clearReceiptOwnerKey() {
    return JSON.stringify([
      groupSettingsActor.current.userId,
      currentRpcSessionGeneration(),
      currentSpaceSelectionGeneration(),
    ]);
  }

  function commitSnapshot(next: ThreadSnapshot | null) {
    if (next) {
      const nextThreadId = next.threadId;
      const key = JSON.stringify([clearReceiptOwnerKey(), nextThreadId]);
      const pendingClear = pendingClearReceipts.current.get(key);
      const matchesReceipt =
        pendingClear &&
        (pendingClear.groupId
          ? next.groupId === pendingClear.groupId
          : next.botId === pendingClear.botId);
      const cleanup = pendingMemoryCleanupEvents.current.get(nextThreadId);
      const before = next;
      next = reconcileBufferedThreadSnapshot(next);
      if (
        matchesReceipt ||
        (cleanup?.scope === draftScopeKeyRef.current &&
          cleanup.owner === clearReceiptOwnerKey() &&
          cleanup.clear)
      )
        reconcileClearHistory(before, next);
      if (matchesReceipt) pendingClearReceipts.current.delete(key);
      pendingMemoryCleanupEvents.current.delete(nextThreadId);
      if (next.memoryCleanupPending === false && !next.memoryCleanupUnconfirmed) {
        const actor = groupSettingsActor.current;
        const scope = JSON.stringify([
          actor.userId,
          selectedSpaceId() ?? actor.spaceId,
          nextThreadId,
        ]);
        dismissedMemoryCleanupNotices.current.delete(JSON.stringify([scope, true]));
      }
    }
    if (next?.computer) {
      const computer = currentComputerStatus(next.computer);
      if (computer !== next.computer) next = { ...next, computer };
    }
    if (next?.botId && !next.memberGrant) {
      const owner = clearReceiptOwnerKey();
      if (botTranscriptCache.current?.owner !== owner)
        botTranscriptCache.current = { owner, threads: new Map() };
      const { threads } = botTranscriptCache.current;
      const target = `bot:${next.botId}`;
      // Retain only the recent transcript. Run state and the subscription cursor
      // still come from the current reader.
      const cached = threads.get(target);
      if (!cached || !("invalidated" in cached)) {
        threads.delete(target);
        threads.set(target, { threadId: next.threadId, messages: next.messages.slice(-50) });
        if (threads.size > 20) {
          const oldest = threads.keys().next().value;
          if (oldest !== undefined) threads.delete(oldest);
        }
      }
    }
    snapshotRef.current = next;
    setSnapshot(withLiveStreamingProgress(next, streamResponsesRef.current));
  }

  function reconcileBufferedThreadSnapshot(next: ThreadSnapshot) {
    const key = JSON.stringify([clearReceiptOwnerKey(), next.threadId]);
    const pendingClear = pendingClearReceipts.current.get(key);
    if (
      pendingClear &&
      (pendingClear.groupId
        ? next.groupId === pendingClear.groupId
        : next.botId === pendingClear.botId)
    ) {
      const cleanupBaseline = next.memoryCleanupCursor ?? next.cursor;
      next = applyThreadClearReceipt(next, pendingClear.receipt);
      next = observeMemoryCleanup(
        { ...next, memoryCleanupCursor: cleanupBaseline },
        pendingClear.receipt,
        pendingClear.receipt.memoryCleanupCursor ?? pendingClear.receipt.clearEventSeq,
      );
    }
    const cleanup = pendingMemoryCleanupEvents.current.get(next.threadId);
    if (cleanup?.scope === draftScopeKeyRef.current && cleanup.owner === clearReceiptOwnerKey()) {
      if (cleanup.clear) next = reduceThreadSnapshot(next, cleanup.clear) ?? next;
      next = applyThreadRunCancellations(next, cleanup.cancelledRunIds ?? []);
      next = observeMemoryCleanup(
        { ...next, memoryCleanupCursor: next.memoryCleanupCursor ?? next.cursor },
        cleanup.payload,
        cleanup.seq,
      );
    }
    return next;
  }

  useEffect(() => {
    setSnapshot(withLiveStreamingProgress(snapshotRef.current, streamResponses));
  }, [streamResponses]);

  function commitComputer(
    next: ComputerStatus | null,
    observation: "snapshot" | "running-event" | "attendance-read" = "snapshot",
  ) {
    if (next) next = currentComputerStatus(next);
    const before = computerRef.current;
    computerRef.current = next;
    setComputer(next);
    const confirmed = screenReadiness.current?.confirmed;
    // An in-flight first read can confirm a snapshot; events invalidate a possibly older read.
    if (
      observation !== "attendance-read" &&
      (next !== before || observation === "running-event") &&
      next?.state === "running" &&
      (before?.state !== "running" || confirmed !== true) &&
      (observation === "running-event" || typeof confirmed === "boolean")
    )
      recheckComputerStatus.current?.(next.botId);
  }

  function commitComputerEvent(next: ComputerStatus | null, event: ProductEvent) {
    commitComputer(
      next,
      event.type === "computer.status" &&
        event.payload.status === "running" &&
        next?.botId === event.botId
        ? "running-event"
        : "snapshot",
    );
    if (
      event.type === "computer.status" &&
      event.payload.workspaceSaveChanged === true &&
      next?.botId === event.botId
    ) {
      recheckComputerStatus.current?.(event.botId);
    }
  }

  function updateSnapshot(update: (prev: ThreadSnapshot | null) => ThreadSnapshot | null) {
    commitSnapshot(update(snapshotRef.current));
  }
  const [connectionsRevision, setConnectionsRevision] = useState(0);
  const connectionsChanged = useCallback(() => setConnectionsRevision((value) => value + 1), []);
  const [settingsOpen, setSettingsOpen] = useState(() => {
    const entry = searchParams.get("slackInstallation");
    return Boolean(entry && !(entry === "settings" && searchParams.get("spaceId")));
  });
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(() =>
    searchParams.has("slackInstallation") ? "messaging" : "general",
  );
  const [integrationView, setIntegrationView] = useState<IntegrationView>("all");
  const [integrationEntry, setIntegrationEntry] = useState(0);
  const [mcpReviewId, setMcpReviewId] = useState<string>();
  const [settingsSpaceId, setSettingsSpaceId] = useState<string | null>(null);
  const [slackOutcome, setSlackOutcome] = useState(
    () => searchParams.get("slackInstallation") ?? undefined,
  );
  const [slackEntrySpaceId, setSlackEntrySpaceId] = useState(() =>
    slackOutcome === "settings" ? searchParams.get("spaceId") : null,
  );
  const [slackEntryUnavailable, setSlackEntryUnavailable] = useState(false);
  const messagingSettingsOpen = settingsOpen && settingsSection === "messaging";
  useEffect(() => {
    if (!searchParams.has("slackInstallation")) return;
    const cleaned = new URLSearchParams(searchParams);
    if (cleaned.get("slackInstallation") === "settings") cleaned.delete("spaceId");
    cleaned.delete("slackInstallation");
    setSearchParams(cleaned, { replace: true });
  }, [searchParams, setSearchParams]);
  const [messagingSurfaceEnabled, setMessagingSurfaceEnabled] = useState(false);
  const [messagingProviders, setMessagingProviders] = useState<string[]>([]);
  const [linkedMessagingProviders, setLinkedMessagingProviders] = useState<string[]>([]);
  const [memoryProviderConfig, setMemoryProviderConfig] = useState<
    SpaceMemoryConfig | null | undefined
  >(undefined);
  const memoryProviderConfigRevision = useRef(0);
  const [memoryReloadRevision, setMemoryReloadRevision] = useState(0);
  const call = useCallSession();
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [dismissedRunErrorIds, setDismissedRunErrorIds] =
    useState<ReadonlySet<string>>(readSeenRunErrorIds);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const mobileSidebarSwipeRef = useRef<{ startX: number; startY: number } | null>(null);
  const [draggedBotId, setDraggedBotId] = useState<string | null>(null);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [pendingChat, setPendingChat] = useState(newChatDraft);
  const inNewChat = searchParams.has("new-chat");
  const inGroup = Boolean(groupId);
  const active = inGroup || inNewChat ? undefined : (bots.find((b) => b.id === botId) ?? bots[0]);
  const singleDraftRecipient = inNewChat && pendingChat.botIds.length === 1;
  const skillBot = singleDraftRecipient
    ? bots.find((bot) => bot.id === pendingChat.botIds[0])
    : active;
  const composerSkillIds =
    skillBot?.chatAccess?.kind === "member" || (singleDraftRecipient && !skillBot)
      ? NO_SKILL_IDS
      : skillBot?.skillIds;
  const memberGrant = active?.chatAccess?.kind === "member" ? active.chatAccess.grant : undefined;
  const isMemberChat = memberGrant !== undefined;
  const sharedChat = active?.chatAccess?.kind === "member" && Boolean(active.chatAccess.sharedChat);
  const privateGrant =
    memberGrant &&
    !sharedChat &&
    snapshot?.memberGrant === memberGrant &&
    snapshot.botId === active?.id
      ? memberGrant
      : undefined;
  const [privatePanel, setPrivatePanel] = useState<string>();
  const privatePanelOpen = Boolean(privateGrant && privatePanel === privateGrant);
  // A creator panel can outlive its route until effects run. Never mount it for a member.
  const panel =
    isMemberChat &&
    !(privatePanelOpen && (requestedPanel === "computer" || requestedPanel === "routine")) &&
    requestedPanel !== "settings" &&
    requestedPanel !== "create" &&
    requestedPanel !== "create-group"
      ? null
      : requestedPanel;
  const pendingChatRef = useRef(pendingChat);
  pendingChatRef.current = pendingChat;
  const inNewChatRef = useRef(inNewChat);
  inNewChatRef.current = inNewChat;
  const [botsSidebarCollapsed, setBotsSidebarCollapsed] = useState(false);
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const [spacePickerOpen, setSpacePickerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const sidebarSearchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    function closeMobileSidebar() {
      if (desktop.matches) setMobileSidebarOpen(false);
    }
    closeMobileSidebar();
    desktop.addEventListener("change", closeMobileSidebar);
    return () => desktop.removeEventListener("change", closeMobileSidebar);
  }, []);
  const [activityMode, setActivityMode] = useState(readActivityMode);
  const toggleActivityMode = useCallback(() => {
    setActivityMode((on) => {
      const next = !on;
      writeActivityMode(next);
      return next;
    });
  }, []);
  const [botMenu, setBotMenu] = useState<{
    kind: "bot" | "group";
    id: string;
    position: ContextMenuPosition;
  } | null>(null);
  // The context menu anchors to the pointer, so return focus to the row that opened it.
  const botMenuAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (botMenu || !botMenuAnchor.current) return;
    botMenuAnchor.current.focus();
    botMenuAnchor.current = null;
  }, [botMenu]);
  const [deleteTarget, setDeleteTarget] = useState<Bot | null>(null);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<Group | null>(null);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<Space | null>(null);
  const [renameSpaceTarget, setRenameSpaceTarget] = useState<Space | null>(null);
  const [spaceMenu, setSpaceMenu] = useState<{
    id: string;
    position: ContextMenuPosition;
  } | null>(null);
  const spaceMenuAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (spaceMenu || !spaceMenuAnchor.current) return;
    spaceMenuAnchor.current.focus();
    spaceMenuAnchor.current = null;
  }, [spaceMenu]);
  const closeSpaceMenu = useCallback(() => setSpaceMenu(null), []);
  const spaceMenuTarget = spaceMenu
    ? (spaces.find((space) => space.id === spaceMenu.id) ?? null)
    : null;
  const [clearTarget, setClearTarget] = useState<
    { kind: "bot"; chat: Bot } | { kind: "group"; chat: Group } | null
  >(null);
  const [newSectionTarget, setNewSectionTarget] = useState<
    { kind: "bot"; chat: Bot } | { kind: "group"; chat: Group } | null
  >(null);
  const [renameSectionTarget, setRenameSectionTarget] = useState<{
    section: BotSection;
    spaceId: string;
  } | null>(null);
  const [sectionMenu, setSectionMenu] = useState<{
    section: BotSection;
    spaceId: string;
    position: ContextMenuPosition;
  } | null>(null);
  const [sidebarError, setSidebarError] = useState<string | null>(null);
  const [sidebarNotice, setSidebarNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!sidebarNotice) return;
    const timer = window.setTimeout(() => setSidebarNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [sidebarNotice]);
  const [deletedSection, setDeletedSection] = useState<{
    snapshot: RemovedBotSection;
    spaceId: string;
  } | null>(null);
  const organizationUndo = useRef<(() => Promise<void>) | null>(null);
  const deletionUndo = useRef<(() => Promise<void>) | null>(null);
  const organizationPending = useRef(false);
  const [draggedSection, setDraggedSection] = useState<{ id: string; spaceId: string } | null>(
    null,
  );
  const [draggedChat, setDraggedChat] = useState<SidebarChatTarget | null>(null);
  const sectionMenuAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (sectionMenu || !sectionMenuAnchor.current) return;
    sectionMenuAnchor.current.focus();
    sectionMenuAnchor.current = null;
  }, [sectionMenu]);
  const closeSectionMenu = useCallback(() => setSectionMenu(null), []);
  const [booting, setBooting] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [initialBotsLoaded, setInitialBotsLoaded] = useState(false);
  const [bootstrapMe, setBootstrapMe] = useState<Me | null>();
  const [bootstrapLoad, setBootstrapLoad] = useState<{ pending: boolean; error: unknown }>({
    pending: true,
    error: null,
  });
  const retryBootstrap = useRef(() => {});
  const [threadRetry, setThreadRetry] = useState(0);
  const [threadConnection, setThreadConnection] = useState<{
    target: string;
    status: "loading" | "recovering" | "ready" | "failed";
    error?: string;
  } | null>(null);
  const observeThreadConnection = useCallback(
    (target: string, controller: AbortController) =>
      (status: "loading" | "recovering" | "ready", error?: unknown) => {
        if (controller.signal.aborted) return;
        if (error !== undefined && !isRecoverableReadError(error)) {
          if (botTranscriptCache.current?.owner === clearReceiptOwnerKey())
            botTranscriptCache.current.threads.delete(target);
          setThreadConnection({
            target,
            status: "failed",
            error: errorText(error, t`Could not load this chat.`),
          });
          controller.abort();
          return;
        }
        setThreadConnection({ target, status });
      },
    [t],
  );
  const [keepComputerRecovery, setKeepComputerRecovery] = useState(false);
  const recoveryHoldTimer = useRef<number | undefined>(undefined);
  const showComputerRecoveryHint =
    computersAreUnavailable(bootstrapMe?.sandboxProvider) || keepComputerRecovery;
  const releaseComputerRecovery = useCallback(() => {
    window.clearTimeout(recoveryHoldTimer.current);
    recoveryHoldTimer.current = undefined;
    setKeepComputerRecovery(false);
  }, []);
  const holdComputerRecovery = useCallback(() => {
    setKeepComputerRecovery(true);
    window.clearTimeout(recoveryHoldTimer.current);
    recoveryHoldTimer.current = window.setTimeout(() => {
      recoveryHoldTimer.current = undefined;
      setKeepComputerRecovery(false);
    }, 4000);
  }, []);
  useEffect(() => {
    if (panel !== "computer") releaseComputerRecovery();
  }, [panel, releaseComputerRecovery]);
  useEffect(() => () => window.clearTimeout(recoveryHoldTimer.current), []);
  const [routineDraft, setRoutineDraft] = useState<RoutineDraftState>(emptyRoutineDraft());
  const [routineWebhookSecret, setRoutineWebhookSecret] = useState<string | null>(null);
  const [editingRoutine, setEditingRoutine] = useState<Routine | null>(null);
  const [deleteRoutineTarget, setDeleteRoutineTarget] = useState<Routine | null>(null);
  const [savingRoutine, setSavingRoutine] = useState(false);
  const [runningRoutine, setRunningRoutine] = useState(false);
  const [routineError, setRoutineError] = useState<string | { saveError: unknown } | null>(null);
  const [screenUrl, setScreenUrl] = useState<string | null>(null);
  const [visibleComputerScreen, setVisibleComputerScreen] = useState<{
    botId: string;
    ownerKey: string;
    spaceId: string | null;
    selection: number;
  } | null>(null);
  const workspace = useRef<WorkspaceHandle>(null);
  const [immersive, setImmersive] = useState(false);
  const [takingComputerControl, setTakingComputerControl] = useState(false);
  const computerControlPending = useRef(false);
  const [computerBotId, setComputerBotId] = useState<string | undefined>();
  const computerOpenRef = useRef(false);
  const computerBotIdRef = useRef<string | undefined>(undefined);
  const computerBootEpoch = useRef(0);
  const computerControlEpoch = useRef(0);
  const computerBootObservation = useRef<(() => boolean) | null>(null);
  const computerBootAttempt = useRef<{
    botId: string;
    isCurrent: () => boolean;
    promise: Promise<ComputerStatus>;
    intent: { allowWake: boolean };
  } | null>(null);
  function invalidateComputerBoot() {
    computerBootEpoch.current += 1;
    computerControlEpoch.current += 1;
    computerBootObservation.current = null;
    computerBootAttempt.current = null;
    if (failedComputerReleaseRef.current) {
      setFailedComputerRelease(null);
      setComputerError(null);
      setComputerErrorFromScreen(false);
    }
    setBooting(false);
  }
  const openComputerRef = useRef<(botId?: string) => Promise<boolean>>(async () => false);
  const [computerViewport, setComputerViewport] = useState<{
    height: number;
    offsetTop: number;
  } | null>(null);
  const [computerError, setComputerError] = useState<string | null>(null);
  // Screen-load failures can sit beside a still-valid embed URL; boot and
  // takeover failures must stay visible even when a URL remains.
  const [computerErrorFromScreen, setComputerErrorFromScreen] = useState(false);
  const [failedComputerRelease, setFailedComputerReleaseState] = useState<{
    botId: string;
    reason?: ComputerReleaseReason;
    released?: boolean;
  } | null>(null);
  const failedComputerReleaseRef = useRef<typeof failedComputerRelease>(null);
  function setFailedComputerRelease(failure: typeof failedComputerRelease) {
    failedComputerReleaseRef.current = failure;
    setFailedComputerReleaseState(failure);
  }
  const computerErrorFromScreenRef = useRef(false);
  computerErrorFromScreenRef.current = computerErrorFromScreen;
  useEffect(() => {
    if (!computerOpen) {
      setComputerViewport(null);
      return;
    }
    const viewport = window.visualViewport;
    if (!viewport) return;
    const sync = () => {
      setComputerViewport({ height: viewport.height, offsetTop: viewport.offsetTop });
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
    };
  }, [computerOpen]);
  useEffect(() => {
    if (!session.data?.user) return;
    let cancelled = false;
    void rpc.messaging
      .status()
      .then((status) => {
        if (!cancelled) {
          setMessagingSurfaceEnabled(status.enabled);
          setMessagingProviders(status.providers);
          setLinkedMessagingProviders(
            Array.from(new Set((status.identities ?? []).map((identity) => identity.provider))),
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [session.data?.user]);
  const autoBooted = useRef<string | null>(null);
  const routineSavePending = useRef(false);
  const webhookSecretProvisionRef = useRef(new Map<string, Promise<string>>());
  const ensureWebhookSecret = (botId: string) =>
    sharedInflight(webhookSecretProvisionRef.current, botId, async () => {
      const result = await rpc.bots.rotateWebhookSecret({ botId });
      setRoutineWebhookSecret(result.secret);
      setBots((current) =>
        current.map((bot) => (bot.id === botId ? { ...bot, webhookConfigured: true } : bot)),
      );
      return result.secret;
    });
  const routineSaveRequest = useRef(0);
  const resetRoutineEditor = useCallback((routine: Routine | null, draft?: RoutineDraftState) => {
    routineSaveRequest.current += 1;
    setEditingRoutine(routine);
    setRoutineDraft(draft ?? (routine ? draftFromRoutine(routine) : emptyRoutineDraft()));
    setRoutineWebhookSecret(null);
    setRoutineError(null);
  }, []);
  const routineRunPending = useRef(false);
  const bootstrappedThread = useRef<ThreadSnapshot | null>(null);
  const expandedHistoryThread = useRef<string | null>(null);
  const historyEpoch = useRef(0);
  const jumpGeneration = useRef(0);
  const [scrollRequest, setScrollRequest] = useState<{
    messageId: string;
    nonce: number;
  } | null>(null);
  const clearScrollRequest = useCallback(() => setScrollRequest(null), []);
  const [sentMessageScroll, setSentMessageScroll] = useState<{
    scope: string;
    seq: number;
  } | null>(null);
  const clearSentMessageScroll = useCallback(() => setSentMessageScroll(null), []);
  const initiallyScrolledThread = useRef<string | null>(null);
  const messageScroll = useRef<HTMLDivElement>(null);
  const pinnedAroundRef = useRef<{
    botId?: string;
    groupId?: string;
    messageId: string;
    threadId: string;
    messages: ThreadMessage[];
    olderCursor: number | null;
  } | null>(null);
  const manuallyUnread = useRef(new Set<string>());
  const unreadRequests = useRef(new Map<string, Promise<unknown>>());
  const readVisibleGroups = useRef(new Set<string>());
  const notifiedBrowserEvents = useRef(new Set<string>());
  const pendingBrowserNotifications = useRef(new Map<string, PendingBrowserNotification>());
  const computerVisible = useRef(false);
  const computerSelection = currentSpaceSelectionGeneration();
  const [savedFilesBotId, setSavedFilesBotId] = useState<string | null>(null);
  useEffect(() => {
    if (!privateGrant) return;
    return () => {
      invalidateComputerBoot();
      setPrivatePanel(undefined);
      setComputerOpen(false);
      setComputerBotId(undefined);
      commitComputer(null);
      setScreenUrl(null);
      setTaughtSkills([]);
      setTaughtSkillsBotId(null);
      setRoutines([]);
      setRoutinesBotId(null);
      resetRoutineEditor(null);
      setDeleteRoutineTarget(null);
    };
  }, [privateGrant, resetRoutineEditor]);
  const watchingComputer =
    (!isMemberChat || privatePanelOpen) && (panel === "computer" || computerOpen);
  computerVisible.current = watchingComputer;
  const autoSpoken = useRef<string | null>(null);
  const autoSpokenBotId = useRef<string | null>(null);

  const liveEditingRoutine =
    editingRoutine && active?.id === routinesBotId
      ? routines.find((routine) => routine.id === editingRoutine.id)
      : undefined;
  const computerBot =
    (computerBotId ? bots.find((bot) => bot.id === computerBotId) : undefined) ?? active;
  computerOpenRef.current = computerOpen;
  computerBotIdRef.current = computerBotId ?? active?.id;
  const activeGroup = inNewChat ? undefined : groups.find((group) => group.id === groupId);
  const activeBotGroups = active
    ? groups.filter((group) => group.members.some((member) => member.botId === active.id))
    : [];
  const draftScopeKey =
    userId && bootstrapMe?.spaceId && (inNewChat || groupId || active?.id)
      ? makeComposerDraftKey({
          userId,
          spaceId: bootstrapMe.spaceId,
          targetKind: inNewChat ? "new-chat" : inGroup ? "group" : "bot",
          targetId: inNewChat ? pendingChat.id : inGroup ? groupId! : active!.id,
          sharedChat,
        })
      : null;
  const botActivation = useMemo(() => Symbol(draftScopeKey ?? undefined), [draftScopeKey]);
  const [validatedTimelineActivation, setValidatedTimelineActivation] = useState<symbol>();
  const peerConversation = !panel && peerSelection?.scope === draftScopeKey ? peerSelection : null;
  const selectedHelper =
    !panel && !peerConversation && helperSelection?.activation === botActivation
      ? helperSelection
      : null;
  const responsiveOnHand = panel === "on-hand" && restoredOnHand;
  const { layout, resizePanel, isDesktop, viewportWidth, panelVisible, peerFullPage } =
    useDesktopWorkspaceLayout({
      sidebarCollapsed: botsSidebarCollapsed,
      panelOpen: Boolean(
        selectedHelper || (panel && (active || activeGroup || panel === "create")),
      ),
      panelRequiresWideLayout: responsiveOnHand || !!selectedHelper,
      peerPanelOpen: Boolean(peerConversation),
    });
  peerFullPageRef.current = peerFullPage;
  const { draft: composerDraft, updateDraft: updateComposerDraft } =
    useComposerDraft(draftScopeKey);
  const draftScopeKeyRef = useRef(draftScopeKey);
  draftScopeKeyRef.current = draftScopeKey;
  const threadCheckpoint = useRef<{
    scope: string;
    threadId: string;
    cursor: number;
  } | null>(null);
  useEffect(() => {
    if (threadCheckpoint.current?.scope !== draftScopeKey) threadCheckpoint.current = null;
  }, [draftScopeKey]);
  useEffect(() => {
    const selected = composerDraft.selectedSkill;
    if (selected && composerSkillIds && !composerSkillIds.includes(selected.id)) {
      updateComposerDraft({ selectedSkill: null });
    }
  }, [composerSkillIds, composerDraft.selectedSkill, updateComposerDraft]);
  const pendingAttachments = composerDraft.attachments;
  const activePendingAttachments = pendingAttachments;
  const replyTarget = composerDraft.replyTarget;
  const replyQuote = composerDraft.replyQuote;
  const setReplyTarget = (value: ThreadMessage | null) =>
    updateComposerDraft({ replyTarget: value });
  const setReplyQuote = (value: string | null) => updateComposerDraft({ replyQuote: value });
  const activeRoutines = !inGroup && routinesBotId === active?.id ? routines : [];
  const panelTarget = inGroup ? activeGroup?.id : active?.id;
  const panelStorageKey =
    userId && bootstrapMe?.spaceId && panelTarget
      ? rightPanelStorageKey(userId, bootstrapMe.spaceId, inGroup ? "group" : "bot", panelTarget)
      : null;
  panelStorageKeyRef.current = panelStorageKey;
  const openChatLink = useCallback(
    (href: string) => {
      const session = parseT3SessionLink(href);
      if (!session || !panelStorageKey) return false;
      setT3Session((current) => ({
        scope: panelStorageKey,
        session,
        openCount: (current?.openCount ?? 0) + 1,
      }));
      setPanel("t3-session");
      return true;
    },
    [panelStorageKey, setPanel],
  );
  const onHandBotId = active?.chatAccess?.kind === "member" ? undefined : active?.id;
  const [onHandRevision, setOnHandRevision] = useState(0);
  const [onHandSelection, setOnHandSelection] = useState<{
    scope: string | null;
    id: string | null;
  }>();
  const [onHandData, setOnHandData] = useState<{
    scope: string;
    refreshCount?: number;
    items?: HoldingListItem[];
    failed?: boolean;
  }>();
  const [holdingTimeline, setHoldingTimeline] = useState<{
    scope: string;
    events: HoldingActivity[];
    clearEventSeq: number;
    clearGeneration: number;
    olderRunCursor: string | number | null;
    latestHistoryEventSeq: number;
    latestHistoryRunIds: string[];
  }>();
  const olderHoldingRequest = useRef<{ scope: string; controller: AbortController } | null>(null);
  const [loadingHoldingScope, setLoadingHoldingScope] = useState<string | null>(null);
  const holdingTimelineGeneration = useRef(0);
  const holdingFailureCursor = useRef<{ scope: string; seq: number }>(undefined);
  const [holdingTimelineRevision, refreshHoldingTimeline] = useState(0);
  const cancelOlderHoldingRuns = useCallback((scope: string) => {
    const request = olderHoldingRequest.current;
    if (request?.scope !== scope) return;
    olderHoldingRequest.current = null;
    request.controller.abort();
    setLoadingHoldingScope(null);
  }, []);
  const resetHoldingTimelineForBot = useCallback(
    (userId: string, spaceId: string, botId: string, clearEventSeq?: number) => {
      const scope = rightPanelStorageKey(userId, spaceId, "bot", botId);
      setHoldingTimeline((current) =>
        current?.scope === scope &&
        (clearEventSeq === undefined || current.clearEventSeq < clearEventSeq)
          ? undefined
          : current,
      );
      if (panelStorageKeyRef.current === scope) {
        holdingTimelineGeneration.current++;
        cancelOlderHoldingRuns(scope);
        refreshHoldingTimeline((revision) => revision + 1);
      }
    },
    [cancelOlderHoldingRuns],
  );
  const currentOnHand = onHandData?.scope === panelStorageKey ? onHandData : undefined;
  const onHandCount = currentOnHand?.items
    ? currentOnHand.items.filter((item) => item.status === "open" && item.kind !== "standing")
        .length
    : (holdingSummaries[onHandBotId ?? ""]?.openCount ?? 0);
  const selectedHoldingId = onHandSelection?.scope === panelStorageKey ? onHandSelection.id : null;
  const requestOnHand = useCallback(
    (id: string) => {
      setOnHandSelection({ scope: panelStorageKey, id });
      setPanel("on-hand");
    },
    [panelStorageKey, setPanel],
  );
  const openHoldingSession = useCallback(
    (session: BotT3Session) => {
      if (session.session) openChatLink(t3SessionLink(session.session));
    },
    [openChatLink],
  );
  useEffect(() => {
    if (!panelStorageKey || !onHandBotId || !rpc.holdings) return;
    const scope = panelStorageKey;
    const id = onHandBotId;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      setOnHandData((previous) => {
        const current = previous?.scope === scope ? previous : undefined;
        return { ...current, scope, refreshCount: (current?.refreshCount ?? 0) + 1 };
      });
      function update(value: Partial<NonNullable<typeof onHandData>>) {
        if (controller.signal.aborted) return;
        setOnHandData((previous) => ({
          ...(previous?.scope === scope ? previous : {}),
          ...value,
          scope,
        }));
      }
      await rpc.holdings
        .list({ botId: id }, options)
        .then((items) => update({ items, failed: false }))
        .catch(() => update({ failed: true }));
      pending = false;
    }
    void load();
    const poll = scheduleAdaptivePoll({
      activeMs: PANEL_POLL_ACTIVE_MS,
      onTick: () => void load(),
      refreshOnWakeIfStale: true,
    });
    return () => {
      controller.abort();
      poll.dispose();
    };
  }, [panelStorageKey, onHandBotId, onHandRevision]);
  function updateOnHand(item: ScratchpadItem | null, id: string) {
    setOnHandData((previous) => {
      if (!previous?.items || previous.scope !== panelStorageKey) return previous;
      const items = item
        ? previous.items.map((row) => (row.id === id ? { ...item, waitKinds: [] } : row))
        : previous.items.filter((row) => row.id !== id);
      return { ...previous, items };
    });
    setOnHandRevision((value) => value + 1);
    void refreshHoldingSummaries();
  }
  const activeTaughtSkills = taughtSkillsBotId === active?.id ? taughtSkills : [];
  const recordingSkill = activeTaughtSkills.find((skill) => skill.status === "recording") ?? null;
  const canShowComputerChat =
    computerOpen &&
    !booting &&
    !recordingSkill &&
    !isMemberChat &&
    viewportWidth >= 1024 &&
    !!active &&
    computerBot?.id === active.id;
  const besideComputer = canShowComputerChat && showComputerChat && !immersive;
  const chatCovered = mobileSidebarOpen || peerFullPage || (computerOpen && !besideComputer);
  const computerChatLabel = besideComputer ? t`Hide chat` : t`Show chat`;
  useEffect(() => {
    if (!computerOpen) setShowComputerChat(false);
  }, [computerOpen]);
  const routeBotId = useRef<string | undefined>(botId);
  routeBotId.current = botId;
  const routeGroupId = useRef<string | undefined>(groupId);
  routeGroupId.current = groupId;
  const activeBotId = useRef<string | undefined>(inGroup ? undefined : active?.id);
  activeBotId.current = inGroup ? undefined : active?.id;
  const activeGroupId = useRef<string | undefined>(groupId);
  activeGroupId.current = inNewChat ? undefined : groupId;
  const settingsCurrentSpaceId = selectedSpaceId() ?? bootstrapMe?.spaceId ?? null;
  const settingsTargetId = settingsSpaceId ?? settingsCurrentSpaceId;
  const settingsSpace = spaces.find((entry) => entry.id === settingsTargetId) ?? null;
  const settingsOwnerKey = JSON.stringify([userId, session.data?.session.id]);
  const pages = usePagesForChat(
    JSON.stringify([
      settingsOwnerKey,
      settingsCurrentSpaceId,
      currentSpaceSelectionGeneration(),
      botId,
      groupId,
    ]),
    settingsCurrentSpaceId,
  );
  // Changing the Page binding must not restart the chat reader during a Space switch.
  const observePageSave = useEffectEvent((event: ProductEvent) => {
    pages.store.onPageSave(pages.session.dock.get().page?.id, event);
  });
  const settingsOwner = useMemo(() => ({ key: settingsOwnerKey }), [settingsOwnerKey]);
  const voiceStatusRequest = useRef(0);
  const refreshSettingsVoiceStatus = useCallback(async () => {
    const owner = settingsOwner;
    const spaceId = settingsCurrentSpaceId;
    const generation = currentSpaceSelectionGeneration();
    const current = () =>
      owner === committedSettingsOwner.current &&
      generation === currentSpaceSelectionGeneration() &&
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null) === spaceId;
    if (!current()) return;
    const request = ++voiceStatusRequest.current;
    const client = createSpaceRpc(spaceId, current);
    try {
      const status = await Promise.race([client.voice.status(), voiceStatusRefreshTimeout()]);
      if (request === voiceStatusRequest.current && current()) setVoiceStatus(status);
    } catch {
      if (request === voiceStatusRequest.current && current()) setVoiceStatus(null);
    }
  }, [settingsOwner, settingsCurrentSpaceId]);
  const sidebarAnnouncements = useSidebarAnnouncements(
    JSON.stringify([settingsOwnerKey, bootstrapMe?.spaceId, currentSpaceSelectionGeneration()]),
  );
  const creationSpaceId = userId && bootstrapMe?.userId === userId ? bootstrapMe.spaceId : null;
  const routineMessagingBot =
    !isMemberChat && panel === "routine" && !inGroup ? active?.id : undefined;
  const routineMessagingScope =
    routineMessagingBot && creationSpaceId && creationSpaceId === settingsCurrentSpaceId
      ? JSON.stringify([settingsOwnerKey, creationSpaceId, routineMessagingBot])
      : null;
  const [routineSlackResult, setRoutineSlackResult] = useState<{
    scope: string;
    status: "available" | "unavailable" | "error";
  } | null>(null);
  const [routineSlackAttempt, setRoutineSlackAttempt] = useState(0);
  const routineSlackStatus =
    routineSlackResult && routineSlackResult.scope === routineMessagingScope
      ? routineSlackResult.status
      : "checking";
  useEffect(() => {
    setRoutineSlackResult(null);
    if (!routineMessagingScope || !creationSpaceId || messagingSettingsOpen) return;
    const controller = new AbortController();
    void createSpaceRpc(creationSpaceId)
      .messaging.installations.list(undefined, { signal: controller.signal })
      .then(({ available, workspaces }) => {
        if (controller.signal.aborted) return;
        const connected =
          available &&
          workspaces.some(
            ({ botId, status }) => botId === routineMessagingBot && status === "active",
          );
        setRoutineSlackResult({
          scope: routineMessagingScope,
          status: connected ? "available" : "unavailable",
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setRoutineSlackResult({ scope: routineMessagingScope, status: "error" });
        }
      });
    return () => controller.abort();
  }, [
    creationSpaceId,
    messagingSettingsOpen,
    routineMessagingBot,
    routineMessagingScope,
    routineSlackAttempt,
  ]);
  useEffect(() => {
    if (!slackEntrySpaceId || !creationSpaceId || !initialBotsLoaded) return;
    setSlackEntrySpaceId(null);
    if (spaces.some(({ id }) => id === slackEntrySpaceId)) {
      if (slackEntrySpaceId === creationSpaceId) {
        openSettings("messaging");
        return;
      }
      if (selectSpace(slackEntrySpaceId)) {
        window.location.replace("/app?slackInstallation=settings");
        return;
      }
    }
    setSlackEntryUnavailable(true);
  }, [slackEntrySpaceId, creationSpaceId, initialBotsLoaded, spaces]);
  const creationScope = useBotCreation({
    ownerKey: creationSpaceId ? settingsOwnerKey : null,
    spaceId: creationSpaceId,
  });
  const botCreationEditor = useBotCreationEditor({
    scope: creationScope,
    spaceId: creationSpaceId,
    enabled: panel === "create",
  });
  const [, refreshTemplateExample] = useState(0);

  const saveAccountTimezone = useAccountTimezone({
    ownerKey: userId ? settingsOwnerKey : null,
    userId: userId ?? null,
    timezone: bootstrapMe?.userId === userId ? bootstrapMe?.timezone : undefined,
    onTimezoneChanged: (timezone) => {
      setBootstrapMe((current) =>
        current && current.userId === userId ? { ...current, timezone } : current,
      );
    },
  });
  const committedSettingsOwner = useRef<typeof settingsOwner | null>(null);
  useLayoutEffect(() => {
    committedSettingsOwner.current = settingsOwner;
    return () => {
      if (committedSettingsOwner.current === settingsOwner) committedSettingsOwner.current = null;
    };
  }, [settingsOwner]);
  useLayoutEffect(() => {
    computerControlEpoch.current += 1;
    if (computerBootObservation.current && !computerBootObservation.current()) {
      invalidateComputerBoot();
    }
  }, [
    settingsOwner,
    settingsCurrentSpaceId,
    active?.id,
    groupId,
    computerBot?.id,
    computerBot?.computerMode,
  ]);
  useLayoutEffect(() => {
    if (!userId || !creationSpaceId) return;
    const scope = {
      apiOrigin: window.location.origin,
      accountId: userId,
      spaceId: creationSpaceId,
    };
    const targetId = groupId
      ? `group:${groupId}`
      : botId
        ? `bot:${botId}`
        : `space:${creationSpaceId}`;
    const saved = consumePreloadRecoverySnapshot(scope);
    if (saved && !peerFullPage) {
      if (saved.overlayKind === "settings" && saved.targetId.startsWith("space:")) {
        const settingsTarget = saved.targetId.slice(6);
        if (spaces.some((space) => space.id === settingsTarget)) {
          setSettingsSpaceId(settingsTarget);
          setSettingsSection(saved.section ?? "general");
          setSettingsOpen(true);
        }
      } else if (saved.targetId === targetId) {
        if (saved.overlayKind === "messaging") openSettings("messaging");
        if (saved.overlayKind === "plugins") openSettings("integrations");
        if (saved.overlayKind === "mcp") openSettings("integrations", "sources");
      }
    }
    const selection = selectedSpaceId();
    const generation = currentSpaceSelectionGeneration();
    const snapshot =
      peerFullPage || panel === "create" || panel === "create-group"
        ? null
        : settingsOpen
          ? {
              ...scope,
              version: 1 as const,
              overlayKind: "settings" as const,
              targetId: `space:${settingsTargetId ?? creationSpaceId}`,
              section: settingsSection,
            }
          : null;
    return registerPreloadRecoverySnapshot(
      snapshot,
      () =>
        committedSettingsOwner.current === settingsOwner &&
        window.location.origin === scope.apiOrigin &&
        selectedSpaceId() === selection &&
        currentSpaceSelectionGeneration() === generation &&
        routeBotId.current === botId &&
        routeGroupId.current === groupId,
    );
  }, [
    userId,
    creationSpaceId,
    settingsOwner,
    botId,
    groupId,
    spaces,
    peerFullPage,
    panel,
    settingsOpen,
    settingsSection,
    settingsTargetId,
    messagingSettingsOpen,
  ]);
  const groupEditorBinding = useMemo(
    () => ({
      group: panel === "group-settings" ? activeGroup : undefined,
      userId,
      owner: settingsOwner,
      spaceId: bootstrapMe?.spaceId,
      originId: selectedSpaceId(),
      generation: currentSpaceSelectionGeneration(),
    }),
    [panel === "group-settings", activeGroup?.id, userId, bootstrapMe?.spaceId, settingsOwnerKey],
  );
  const committedGroupEditor = useRef<typeof groupEditorBinding | null>(null);
  useLayoutEffect(() => {
    committedGroupEditor.current = groupEditorBinding;
    return () => {
      if (committedGroupEditor.current === groupEditorBinding) committedGroupEditor.current = null;
    };
  }, [groupEditorBinding]);
  const saveGroupSettings = useMemo(() => {
    const binding = groupEditorBinding;
    if (!binding.group || !binding.spaceId) return null;
    const originCurrent = () =>
      binding.owner === committedSettingsOwner.current &&
      binding.userId === groupSettingsActor.current.userId &&
      binding.spaceId === groupSettingsActor.current.spaceId &&
      binding.originId === selectedSpaceId() &&
      binding.generation === currentSpaceSelectionGeneration();
    const isCurrent = () => committedGroupEditor.current === binding && originCurrent();
    const client = createSpaceRpc(binding.spaceId, isCurrent);
    const published = new WeakSet<Group>();
    const publish = (updated: Group) => {
      if (
        !originCurrent() ||
        updated?.id !== binding.group!.id ||
        updated.spaceId !== binding.spaceId ||
        typeof updated.name !== "string" ||
        typeof updated.updatedAt !== "string" ||
        !Array.isArray(updated.members) ||
        !updated.members.every((member) => typeof member?.botId === "string") ||
        published.has(updated)
      )
        return;
      published.add(updated);
      applySavedGroupUpdate(updated, { userId: binding.userId, spaceId: binding.spaceId });
    };
    const save = createGroupSettingsSave({
      group: binding.group,
      update: async (input) => {
        const updated = await client.groups.update({ groupId: binding.group!.id, ...input });
        // A committed write may update the roster after its editor closes, while
        // only the original editor may continue or acknowledge the save.
        publish(updated);
        return updated;
      },
      read: () => client.groups.get({ groupId: binding.group!.id }),
      isCurrent,
      isAmbiguous: (error) => {
        if (error instanceof DOMException && error.name === "AbortError") return false;
        const status =
          error && typeof error === "object" && "status" in error ? error.status : undefined;
        return typeof status !== "number";
      },
    });
    return { save, publish };
  }, [groupEditorBinding]);
  const groupSettingsActor = useRef({ userId, spaceId: bootstrapMe?.spaceId });
  groupSettingsActor.current = { userId, spaceId: bootstrapMe?.spaceId };
  const screenRequest = useRef(0);
  const recheckComputerStatus = useRef<((botId: string) => void) | null>(null);
  const computerVisibilityEpoch = useRef(0);
  const screenReadAbort = useRef<AbortController | null>(null);
  const screenReadiness = useRef<{
    botId: string;
    confirmed: boolean | null;
    wait: Promise<boolean>;
    settle: (running: boolean) => void;
  } | null>(null);
  const contextBot =
    botMenu?.kind === "bot" ? bots.find((bot) => bot.id === botMenu.id) : undefined;
  const contextGroup =
    botMenu?.kind === "group" ? groups.find((group) => group.id === botMenu.id) : undefined;
  const contextChat = contextBot ?? contextGroup;
  const closeBotMenu = useCallback(() => setBotMenu(null), []);
  const updateBotUnread = useCallback((id: string, unread: boolean) => {
    setBots((current) => {
      const bot = current.find((candidate) => candidate.id === id);
      if (!bot || bot.unread === unread) return current;
      return current.map((candidate) =>
        candidate.id === id ? { ...candidate, unread } : candidate,
      );
    });
  }, []);
  const setConversationUnread = useCallback(
    async (target: { botId: string } | { groupId: string }, unread: boolean) => {
      const id = "botId" in target ? target.botId : target.groupId;
      const actor = groupSettingsActor.current;
      const spaceId = selectedSpaceId() ?? actor.spaceId;
      const sameActor = () =>
        spaceId === actor.spaceId &&
        actor.userId === groupSettingsActor.current.userId &&
        actor.spaceId === groupSettingsActor.current.spaceId &&
        spaceId === (selectedSpaceId() ?? groupSettingsActor.current.spaceId);
      const wasManual = manuallyUnread.current.has(id);
      if (unread) manuallyUnread.current.add(id);
      else manuallyUnread.current.delete(id);
      // Preserve the user's last read/unread intent when an earlier request is still in flight.
      const previous = unreadRequests.current.get(id);
      const request = (previous ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          if (!sameActor()) throw new DOMException("Conversation changed", "AbortError");
          return unread ? rpc.threads.markUnread(target) : rpc.threads.markRead(target);
        });
      unreadRequests.current.set(id, request);
      try {
        await request;
        if (!sameActor() || unreadRequests.current.get(id) !== request) return;
        if ("botId" in target) updateBotUnread(id, unread);
        else {
          setGroups((current) =>
            current.map((group) => (group.id === id ? { ...group, unread } : group)),
          );
        }
      } catch (err) {
        if (sameActor() && unreadRequests.current.get(id) === request) {
          if (wasManual) manuallyUnread.current.add(id);
          else manuallyUnread.current.delete(id);
        }
        throw err;
      } finally {
        if (unreadRequests.current.get(id) === request) unreadRequests.current.delete(id);
      }
    },
    [updateBotUnread],
  );
  const markBotRead = useCallback(
    (id: string) => setConversationUnread({ botId: id }, false),
    [setConversationUnread],
  );
  const markBotUnread = useCallback(
    (id: string) => setConversationUnread({ botId: id }, true),
    [setConversationUnread],
  );
  // A bot the user marked unread by hand stays unread until they open it again,
  // otherwise the auto-read below would undo the action on the next window focus.
  const markBotReadIfVisible = useCallback(
    (id: string) => {
      if (activeBotId.current !== id || peerFullPageRef.current || manuallyUnread.current.has(id))
        return;
      if (document.visibilityState === "visible" && document.hasFocus()) {
        void markBotRead(id).catch(() => undefined);
      }
    },
    [markBotRead],
  );
  const deliverBrowserNotification = useCallback((pending: PendingBrowserNotification): boolean => {
    const currentBot = botsRef.current.find((bot) => bot.id === pending.botId);
    if (!currentBot || typeof Notification === "undefined") return true;
    const result = deliverNativeBrowserNotification(
      pending.event,
      currentBot.name || pending.botName,
      {
        enabled: pending.groupNotification || currentBot.notifyOnFinish,
        hideDetails: hideNotificationDetails(),
        pageVisible: document.visibilityState === "visible",
        windowFocused: document.hasFocus(),
        permission: Notification.permission,
        notifiedEventIds: notifiedBrowserEvents.current,
        show: (title, body, tag) => new Notification(title, { body, tag }),
      },
    );
    return result !== "pending";
  }, []);
  const flushPendingBrowserNotifications = useCallback(() => {
    for (const [threadId, pending] of pendingBrowserNotifications.current) {
      if (deliverBrowserNotification(pending)) {
        pendingBrowserNotifications.current.delete(threadId);
      }
    }
  }, [deliverBrowserNotification]);
  const notifyBrowserForEvent = useCallback(
    (
      event: Pick<ProductEvent, "id" | "type" | "threadId" | "seq" | "botId" | "payload">,
      subscribedThreadId: string | undefined,
      initialCursor: number,
      streamReady: boolean,
      botName: string,
      enabled: boolean,
      groupNotification: boolean,
    ) => {
      const botId = event.botId;
      if (typeof botId !== "string") return;
      const eligible = shouldNotifyBrowser(event, {
        subscribedThreadId: subscribedThreadId ?? "",
        initialCursor,
        streamReady,
        pageVisible: document.visibilityState === "visible",
        windowFocused: document.hasFocus(),
        permission: "granted",
        notifiedEventIds: notifiedBrowserEvents.current,
      });
      if (!eligible || !enabled) return;
      const pending = {
        event,
        botId,
        botName,
        groupNotification,
      } satisfies PendingBrowserNotification;
      if (typeof Notification === "undefined" || Notification.permission === "denied") return;
      if (Notification.permission === "default") {
        pendingBrowserNotifications.current.set(event.threadId, pending);
        return;
      }
      if (deliverBrowserNotification(pending)) {
        pendingBrowserNotifications.current.delete(event.threadId);
      } else {
        pendingBrowserNotifications.current.set(event.threadId, pending);
      }
    },
    [deliverBrowserNotification],
  );

  const refreshBots = useCallback(
    async (includeArchived = false, replaceBotOrder = false) => {
      markOnce("rk:renderer:bots-request-start");
      const request = ++botsRefreshEpoch.current;
      const botOrderEpoch = botOrderEpochRef.current;
      const preserveBotOrder = savingBotOrderRef.current || pendingBotOrderRef.current !== null;
      const archivedRequest = includeArchived ? ++archivedBotsRefreshEpoch.current : null;
      botsRefreshInFlight.current += 1;
      try {
        const [navigation, archived, archivedGroupList] = await Promise.all([
          rpc.spaces.list(),
          includeArchived ? rpc.bots.listArchived() : Promise.resolve(null),
          includeArchived ? rpc.groups.listArchived() : Promise.resolve(null),
        ]);
        const { bots: list, botSections: sections, groups: groupList } = navigation.current;
        markOnce("rk:renderer:bots-response");
        const botsFresh = request === botsRefreshEpoch.current;
        const archivedFresh =
          archivedRequest != null && archivedRequest === archivedBotsRefreshEpoch.current;
        // A newer non-archived refresh can win the bots epoch while an older
        // includeArchived request still owns archivedBotsRefreshEpoch — apply
        // whichever slices are still current.
        if (!botsFresh && !archivedFresh) return;
        if (archivedFresh && archived) setArchivedBots(archived);
        if (archivedFresh && archivedGroupList) setArchivedGroups(archivedGroupList);
        if (!botsFresh) return;
        if (
          botOrderEpoch === botOrderEpochRef.current &&
          (replaceBotOrder || (!preserveBotOrder && !savingBotOrderRef.current))
        ) {
          setBots(list);
          if (
            (replaceBotOrder || !savingBotOrderRef.current) &&
            pendingBotOrderRef.current === null
          )
            setBotOrderStatus(null);
        } else {
          // A pending reorder owns only the order. The server requires the latest membership.
          const position = new Map(botsRef.current.map((bot, index) => [bot.id, index]));
          const next = [...list].sort(
            (a, b) => (position.get(a.id) ?? position.size) - (position.get(b.id) ?? position.size),
          );
          setBots(next);
          if (pendingBotOrderRef.current) pendingBotOrderRef.current = reorderableBotIds(next);
        }
        setBotSections(sections);
        setGroups(groupList);
        setSpaces(navigation.spaces);
        setInitialBotsLoaded(true);
        botsRefreshApplied.current = request;
        void refreshHoldingSummaries();
        const pageSearch = privatePageSearch(searchParamsRef.current);
        if (
          !pageSearch &&
          includeArchived &&
          list.length === 0 &&
          archived?.length === 0 &&
          groupList.length === 0 &&
          archivedGroupList?.length === 0 &&
          !navigation.spaces.some((space) => space.hasContent)
        ) {
          // Only the very first bot everywhere needs onboarding. An empty
          // current space with content elsewhere stays in the app so the
          // space can be switched to or deleted instead of trapping the user.
          navigate("/onboarding", { replace: true });
          return;
        }
        if (inNewChatRef.current) return;
        if (!hasThreadRoute(list, groupList, routeBotId.current, routeGroupId.current)) {
          navigate(firstThreadRoute(list, groupList) + pageSearch, { replace: true });
        }
      } finally {
        botsRefreshInFlight.current -= 1;
      }
    },
    [navigate],
  );

  function applySavedGroupUpdate(updated: Group, actor: typeof groupSettingsActor.current) {
    if (
      actor.userId !== groupSettingsActor.current.userId ||
      actor.spaceId !== groupSettingsActor.current.spaceId ||
      updated.spaceId !== actor.spaceId
    )
      return;
    const latest = savedGroupUpdates.current.get(updated.id);
    // Both inline renames and member saves return a complete roster. A response
    // captured by an earlier update must not restore members replaced later.
    if (latest && latest.updatedAt > updated.updatedAt) return;
    savedGroupUpdates.current.set(updated.id, updated);
    // Reads started before the save must not restore the previous roster.
    if (activeGroupId.current === updated.id) groupRefreshEpoch.current += 1;
    botsRefreshEpoch.current += 1;
    botsRefreshApplied.current = botsRefreshEpoch.current;
    setGroups((current) =>
      current.map((group) =>
        group.id === updated.id
          ? {
              ...group,
              name: updated.name,
              members: updated.members,
              updatedAt: group.updatedAt > updated.updatedAt ? group.updatedAt : updated.updatedAt,
            }
          : group,
      ),
    );
    updateSnapshot((current) => syncSavedGroupSnapshot(current, updated));
    void Promise.all([
      refreshBots(),
      activeGroupId.current === updated.id
        ? refreshGroupThreadRef.current(updated.id)
        : Promise.resolve(),
    ]).catch(() => undefined);
  }

  function snapTranscriptToEndAfterFrame() {
    const queuedElement = messageScroll.current;
    if (!queuedElement) return;
    const queuedScrollTop = queuedElement.scrollTop;
    window.requestAnimationFrame(() => {
      const element = messageScroll.current;
      if (transcriptCanSnapAfterFrame(element, queuedElement, queuedScrollTop)) {
        queuedElement.scrollTop = queuedElement.scrollHeight;
      }
    });
  }

  function invalidateHistoryRequests() {
    historyEpoch.current += 1;
    jumpGeneration.current += 1;
    setScrollRequest(null);
    setLoadingOlder(false);
    if (searchParamsRef.current.has("m")) {
      const next = new URLSearchParams(searchParamsRef.current);
      next.delete("m");
      next.delete("attention");
      setSearchParams(next, { replace: true });
    }
  }

  function clearHistoryWindow() {
    expandedHistoryThread.current = null;
    pinnedAroundRef.current = null;
    invalidateHistoryRequests();
  }

  function reconcileClearHistory(previous: ThreadSnapshot, next: ThreadSnapshot) {
    const pinned = pinnedAroundRef.current;
    if (
      !shouldResetHistoryAfterClear(
        previous,
        next,
        pinned?.threadId === previous.threadId ? pinned.messageId : undefined,
      )
    ) {
      if (pinned?.threadId === next.threadId)
        pinnedAroundRef.current = {
          ...pinned,
          messages: next.messages,
          olderCursor: next.olderCursor,
        };
      return;
    }
    expandedHistoryThread.current = null;
    pinnedAroundRef.current = null;
    setScrollRequest(null);
    if (pinned && searchParamsRef.current.get("m") === pinned.messageId) {
      const params = new URLSearchParams(searchParamsRef.current);
      params.delete("m");
      params.delete("attention");
      setSearchParams(params, { replace: true });
    }
    // The clear watermark rejects pre-clear pages without cancelling post-clear reads.
  }

  function retryCurrentThread() {
    if (threadCheckpoint.current?.scope === draftScopeKey) invalidateHistoryRequests();
    else clearHistoryWindow();
    setThreadRetry((value) => value + 1);
  }

  function createThreadReader(
    abort: AbortController,
    commitReaderComputer: (
      next: ComputerStatus | null,
      event: ProductEvent,
    ) => void = commitComputerEvent,
  ) {
    const scope = draftScopeKey;
    const actor = groupSettingsActor.current;
    const spaceId = selectedSpaceId() ?? actor.spaceId;
    const targetBotId = activeBotId.current;
    const targetGroupId = activeGroupId.current;
    const checkpoint = threadCheckpoint.current;
    const resume = checkpoint?.scope === scope ? checkpoint : undefined;
    const owner = clearReceiptOwnerKey();
    const ownsReader = () =>
      !abort.signal.aborted &&
      clearReceiptOwnerKey() === owner &&
      draftScopeKeyRef.current === scope &&
      actor.userId === groupSettingsActor.current.userId &&
      actor.spaceId === groupSettingsActor.current.spaceId &&
      activeBotId.current === targetBotId &&
      activeGroupId.current === targetGroupId &&
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId) === spaceId;
    const bufferCleanupEvent = (event: ProductEvent) => {
      if (!ownsReader()) return false;
      const current = snapshotRef.current;
      if (
        current?.threadId !== event.threadId &&
        (event.type === "thread.cleared" ||
          (event.type === "thread.meta" &&
            (event.payload.memoryCleanupUnconfirmed === true ||
              typeof event.payload.memoryCleanupPending === "boolean")))
      ) {
        const entry = pendingMemoryCleanupEvents.current.get(event.threadId);
        const before = entry?.scope === scope && entry.owner === owner ? entry : undefined;
        const clear =
          event.type === "thread.cleared" && (!before?.clear || event.seq > before.clear.seq)
            ? event
            : before?.clear;
        const { memoryCleanupCursor: seq, ...payload } = observeMemoryCleanup(
          { ...before?.payload, memoryCleanupCursor: before?.seq ?? -1 },
          {
            ...event.payload,
            ...(event.type === "thread.cleared"
              ? { memoryCleanupPending: event.payload.memoryCleanupPending === true }
              : {}),
          },
          event.seq,
        );
        pendingMemoryCleanupEvents.current.set(event.threadId, {
          scope,
          owner,
          seq,
          payload,
          ...(clear ? { clear } : {}),
          cancelledRunIds: [
            ...new Set([
              ...(before?.cancelledRunIds ?? []),
              ...(event.type === "thread.cleared"
                ? (threadClearCancelledRunIds(event.payload) ?? [])
                : []),
            ]),
          ],
        });
        return true;
      }
      return false;
    };
    const applyReaderEvent = (event: ProductEvent) => {
      if (!ownsReader()) return;
      const current = snapshotRef.current;
      if (bufferCleanupEvent(event)) return;
      if (current?.threadId === event.threadId && event.seq <= current.cursor) {
        // The committed snapshot already owns run/computer/approval state.
        // Replay only durable history so old execution events cannot roll it back.
        if (
          event.type === "thread.cleared" ||
          event.type === "thread.meta" ||
          (event.type === "run.cancelled" && Array.isArray(event.payload.cancelledActions)) ||
          event.type === "thread.message.created" ||
          event.type === "thread.message.updated" ||
          event.type === "group.handoff" ||
          event.type === "thread.message.reaction"
        ) {
          const next = reduceThreadSnapshot(current, event);
          if (current && next) {
            const messageId = String(event.payload.messageId ?? event.id);
            if (
              next !== current &&
              (event.type === "thread.message.created" ||
                event.type === "thread.message.updated" ||
                event.type === "group.handoff") &&
              typeof event.payload.messageSeq === "number" &&
              !current.messages.some((message) => message.id === messageId) &&
              next.messages.some((message) => message.id === messageId)
            )
              expandedHistoryThread.current = event.threadId;
            if (event.type === "thread.cleared") reconcileClearHistory(current, next);
            commitSnapshot(next);
          }
        }
        return;
      }
      applyThreadEvent(
        event,
        (next) => {
          if (event.type === "thread.cleared" && current && next)
            reconcileClearHistory(current, next);
          commitSnapshot(next);
        },
        (next) => commitReaderComputer(next, event),
        snapshotRef,
        computerRef,
      );
    };
    return {
      resume,
      ownsReader,
      beforeEvent: (event: ProductEvent) => {
        if (event.type === "thread.cleared" && ownsReader())
          rememberTerminalRunIds(threadClearCancelledRunIds(event.payload) ?? []);

        if (
          event.type === "thread.cleared" &&
          snapshotRef.current?.threadId === event.threadId &&
          ownsReader()
        ) {
          applyReaderEvent(event);
          return true;
        }
        return bufferCleanupEvent(event);
      },
      onCursor: (next: { threadId: string; cursor: number }) => {
        if (scope !== null && ownsReader()) threadCheckpoint.current = { ...next, scope };
      },
      read: (request: Promise<ThreadSnapshot>) => {
        const consumed = threadCheckpoint.current;
        if (
          ownsReader() &&
          consumed?.scope === scope &&
          snapshotRef.current?.threadId === consumed.threadId &&
          snapshotRef.current.messages.length > 0
        )
          expandedHistoryThread.current = consumed.threadId;
        return request;
      },
      applyEvent: applyReaderEvent,
    };
  }

  async function refreshGroupThread(id: string, signal?: AbortSignal) {
    const scrollElement = messageScroll.current;
    const stickToEnd = !scrollElement || transcriptIsNearEnd(scrollElement);
    markOnce("rk:renderer:thread-request-start");
    const epoch = historyEpoch.current;
    const spaceId = selectedSpaceId() ?? groupSettingsActor.current.spaceId;
    const request = ++groupRefreshEpoch.current;
    const snap = await rpc.threads.get(
      { groupId: id, includeRunActivity: true },
      signal ? { signal } : undefined,
    );
    markOnce("rk:renderer:thread-response");
    if (
      signal?.aborted ||
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId) !== spaceId ||
      activeGroupId.current !== id ||
      epoch !== historyEpoch.current ||
      request !== groupRefreshEpoch.current
    )
      return snap;
    const reconciled = reconcileRefreshedThread(
      snapshotRef.current,
      snap,
      computerRef.current,
      expandedHistoryThread.current === snap.threadId,
    );
    commitSnapshot(reconciled.snapshot);
    if (!computerOpenRef.current) commitComputer(null);
    setRoutines([]);
    setRoutinesBotId(null);
    // Keep the search-jump viewport; expandedHistoryThread merge still accepts live messages.
    if (
      stickToEnd &&
      (!scrollElement || transcriptIsNearEnd(scrollElement)) &&
      expandedHistoryThread.current !== snap.threadId
    ) {
      snapTranscriptToEndAfterFrame();
    }
    return snap;
  }

  async function refreshThread(
    id: string,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
    explicitScreen = false,
  ) {
    const scrollElement = messageScroll.current;
    const stickToEnd = !scrollElement || transcriptIsNearEnd(scrollElement);
    markOnce("rk:renderer:thread-request-start");
    const epoch = historyEpoch.current;
    const spaceId = selectedSpaceId() ?? groupSettingsActor.current.spaceId;
    const request = ++threadRefreshEpoch.current;
    const cache = botTranscriptCache.current;
    const target = `bot:${id}`;
    const cached = cache?.threads.get(target);
    // Apply threads.get as soon as it returns so stop/takeover status is not held behind
    // routines/skills/screen fetches (progress can advance the cursor meanwhile).
    const client = isCurrent ? createSpaceRpc(spaceId ?? null, isCurrent) : rpc;
    const snap = await client.threads.get(
      { botId: id, includeRunActivity: true },
      signal ? { signal } : undefined,
    );
    markOnce("rk:renderer:thread-response");
    if (
      isCurrent?.() === false ||
      signal?.aborted ||
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId) !== spaceId ||
      activeBotId.current !== id ||
      epoch !== historyEpoch.current ||
      request !== threadRefreshEpoch.current
    ) {
      return snap;
    }
    const previous = snapshotRef.current;
    const revalidatesClear =
      cached &&
      "invalidated" in cached &&
      cache?.owner === clearReceiptOwnerKey() &&
      cache.threads.get(target) === cached &&
      (previous?.threadId !== snap.threadId || previous.cursor <= snap.cursor);
    if (revalidatesClear) cache.threads.delete(target);
    const reconciled = reconcileRefreshedThread(
      previous,
      snap,
      computerRef.current,
      !revalidatesClear && expandedHistoryThread.current === snap.threadId,
    );
    commitSnapshot(reconciled.snapshot);
    setValidatedTimelineActivation(botActivation);
    if (!snap.memberGrant) {
      commitComputer(reconciled.computer);
      cacheComputerFor(id, { computer: reconciled.computer });
    }
    if (
      stickToEnd &&
      (!scrollElement || transcriptIsNearEnd(scrollElement)) &&
      expandedHistoryThread.current !== snap.threadId
    ) {
      snapTranscriptToEndAfterFrame();
    }
    if (snap.sharedChat) return snap;
    void Promise.all([
      rpc.routines.list({ botId: id, memberGrant: snap.memberGrant }).catch(() => null),
      rpc.skills.list({ botId: id, memberGrant: snap.memberGrant }).catch(() => null),
      snap.memberGrant && !privateGrant
        ? null
        : refreshComputerScreen(id, isCurrent, explicitScreen).catch(() => null),
    ]).then(([routines, skills]) => {
      if (
        isCurrent?.() === false ||
        signal?.aborted ||
        (selectedSpaceId() ?? groupSettingsActor.current.spaceId) !== spaceId ||
        activeBotId.current !== id ||
        epoch !== historyEpoch.current ||
        snapshotRef.current?.memberGrant !== snap.memberGrant ||
        request !== threadRefreshEpoch.current
      ) {
        return;
      }
      if (routines) {
        setRoutines(routines);
        setRoutinesBotId(id);
      }
      if (skills) {
        setTaughtSkills(skills);
        setTaughtSkillsBotId(id);
      }
    });
    return snap;
  }

  const [grantToRecheck, setGrantToRecheck] = useState<string>();
  const dismissPrivateTools = useCallback(
    (grant: string, mayBeMissingItem = false) => {
      if (snapshotRef.current?.memberGrant !== grant || snapshotRef.current.sharedChat)
        return false;
      threadRefreshEpoch.current += 1;
      jumpGeneration.current += 1;
      commitSnapshot(null);
      setPanel(null);
      if (mayBeMissingItem) setGrantToRecheck(grant);
      void refreshBots().catch(() => undefined);
      return true;
    },
    [refreshBots, setPanel],
  );

  useLayoutEffect(() => {
    if (isMemberChat && !sharedChat) return subscribeMemberToolDenial(dismissPrivateTools);
  }, [isMemberChat, sharedChat, dismissPrivateTools]);

  // A deleted routine or skill also returns 404. Once its panels have unmounted,
  // revalidate the chat alone, without replaying the denied tool request.
  useEffect(() => {
    if (!grantToRecheck) return;
    if (!active || memberGrant !== grantToRecheck || sharedChat) {
      setGrantToRecheck(undefined);
      return;
    }
    const abort = new AbortController();
    const owner = clearReceiptOwnerKey();
    const request = threadRefreshEpoch.current;
    void readThreadSnapshot(abort.signal, (signal) =>
      rpc.threads.get({ botId: active.id, includeRunActivity: true }, { signal }),
    )
      .then((fresh) => {
        if (
          !abort.signal.aborted &&
          owner === clearReceiptOwnerKey() &&
          request === threadRefreshEpoch.current &&
          !snapshotRef.current &&
          fresh.botId === activeBotId.current &&
          fresh.memberGrant === grantToRecheck &&
          !fresh.sharedChat
        )
          commitSnapshot(fresh);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!abort.signal.aborted) setGrantToRecheck(undefined);
      });
    return () => abort.abort();
  }, [active?.id, grantToRecheck, memberGrant, sharedChat]);

  function dismissDeniedPrivateComputer(error: unknown) {
    return !!privateGrant && memberAccessDenied(error) && dismissPrivateTools(privateGrant);
  }

  const handleTeachingInputError = useCallback(
    (error: unknown) => {
      // A plain 403 on input can mean only the write lease expired.
      if (
        memberComputerAccessDenied(error) ||
        (error as { status?: number } | null)?.status === 404
      )
        dismissDeniedPrivateComputer(error);
    },
    [privateGrant, refreshBots],
  );

  async function refreshComputerScreen(id: string, isCurrent?: () => boolean, explicit = false) {
    if (!computerVisible.current || document.visibilityState !== "visible") return null;
    const observation = screenReadiness.current;
    if (
      !explicit &&
      (!observation ||
        observation.botId !== id ||
        !(await observation.wait) ||
        screenReadiness.current !== observation)
    )
      return null;
    if (
      !computerVisible.current ||
      document.visibilityState !== "visible" ||
      isCurrent?.() === false
    )
      return null;
    const request = ++screenRequest.current;
    const actor = groupSettingsActor.current;
    const owner = committedSettingsOwner.current;
    const spaceId = selectedSpaceId() ?? actor.spaceId ?? null;
    const selection = currentSpaceSelectionGeneration();
    screenReadAbort.current?.abort();
    const abort = new AbortController();
    screenReadAbort.current = abort;
    const current = () =>
      !abort.signal.aborted &&
      isCurrent?.() !== false &&
      request === screenRequest.current &&
      (activeBotId.current === id || computerBotIdRef.current === id) &&
      computerVisible.current &&
      document.visibilityState === "visible" &&
      owner === committedSettingsOwner.current &&
      actor.userId === groupSettingsActor.current.userId &&
      actor.spaceId === groupSettingsActor.current.spaceId &&
      spaceId === (selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null) &&
      selection === currentSpaceSelectionGeneration();
    const client = createSpaceRpc(spaceId, current);
    try {
      return await loadComputerScreen({
        load: () =>
          client.computer
            .screenUrl(
              { ...(privateGrant && { memberGrant: privateGrant }), botId: id },
              { signal: abort.signal },
            )
            .catch((error) => {
              if (current()) dismissDeniedPrivateComputer(error);
              throw error;
            }),
        isCurrent: current,
        commit: (screen) => {
          setScreenUrl(screen.url);
          // A screen read replaces only its own error; a failed control action keeps its retry.
          if (
            !failedComputerReleaseRef.current &&
            (screen.error || computerErrorFromScreenRef.current)
          ) {
            setComputerError(screen.error);
            setComputerErrorFromScreen(Boolean(screen.error));
          }
          cacheComputerFor(id, { screenUrl: screen.url });
        },
        fallbackError: t`Could not connect to the computer screen`,
      });
    } finally {
      if (screenReadAbort.current === abort) screenReadAbort.current = null;
    }
  }

  async function loadOlderMessages() {
    const targetBotId = inGroup ? undefined : active?.id;
    const targetGroupId = inGroup ? groupId : undefined;
    const snapshotMatchesTarget = targetGroupId
      ? snapshot?.groupId === targetGroupId
      : snapshot?.botId === targetBotId;
    if (
      (!targetBotId && !targetGroupId) ||
      !snapshotMatchesTarget ||
      snapshot?.olderCursor == null ||
      loadingOlder
    )
      return;
    pinnedAroundRef.current = null;
    const scrollElement = messageScroll.current;
    const previousHeight = scrollElement?.scrollHeight ?? 0;
    const epoch = historyEpoch.current;
    const spaceId = selectedSpaceId() ?? groupSettingsActor.current.spaceId;
    const before = snapshot.olderCursor;
    const requestCursor = snapshotRef.current?.cursor ?? -1;
    setLoadingOlder(true);
    try {
      const target = targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! };
      const [page, snap] = await Promise.all([
        rpc.threads.messages({ ...target, before }),
        rpc.threads.get({ ...target, includeRunActivity: true }),
      ]);
      if (
        epoch !== historyEpoch.current ||
        (selectedSpaceId() ?? groupSettingsActor.current.spaceId) !== spaceId ||
        activeBotId.current !== targetBotId ||
        activeGroupId.current !== targetGroupId
      )
        return;
      const current = reconcileRefreshedThread(
        snapshotRef.current,
        snap,
        computerRef.current,
        true,
      );
      const next = prependThreadMessagePage(current.snapshot, page, requestCursor);
      const admitted = current.snapshot.olderCursor !== null && next !== current.snapshot;
      if (admitted) expandedHistoryThread.current = page.threadId;
      commitSnapshot(next);
      if (!admitted || !next) return;
      window.requestAnimationFrame(() => {
        const element = messageScroll.current;
        if (
          epoch === historyEpoch.current &&
          (selectedSpaceId() ?? groupSettingsActor.current.spaceId) === spaceId &&
          activeBotId.current === targetBotId &&
          activeGroupId.current === targetGroupId &&
          element &&
          element === scrollElement
        )
          element.scrollTop += element.scrollHeight - previousHeight;
      });
      return next.messages;
    } catch {
      // Leave the existing page and approval controls intact; the next load can retry.
    } finally {
      if (
        epoch === historyEpoch.current &&
        (selectedSpaceId() ?? groupSettingsActor.current.spaceId) === spaceId &&
        activeBotId.current === targetBotId &&
        activeGroupId.current === targetGroupId
      )
        setLoadingOlder(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    const providerConfigRevision = memoryProviderConfigRevision.current;
    const selection = currentSpaceSelectionGeneration();
    const current = () =>
      !cancelled &&
      committedSettingsOwner.current === settingsOwner &&
      currentSpaceSelectionGeneration() === selection &&
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null) === settingsCurrentSpaceId;
    const client = createSpaceRpc(settingsCurrentSpaceId, current);
    void client.memory
      .providerConfig()
      .then((providerConfig) => {
        if (current() && memoryProviderConfigRevision.current === providerConfigRevision) {
          setMemoryProviderConfig(providerConfig);
        }
      })
      .catch(() => {
        if (current() && memoryProviderConfigRevision.current === providerConfigRevision) {
          setMemoryProviderConfig(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settingsOwner, settingsCurrentSpaceId, memoryReloadRevision]);

  useEffect(() => {
    let cancelled = false;
    let bootstrapInFlight = false;
    let bootstrapReady = false;
    let bootstrapBlocked = false;
    let fallbackRequested = false;
    let poll: ReturnType<typeof scheduleAdaptivePoll> | undefined;
    const initialize = async () => {
      if (cancelled || bootstrapInFlight || bootstrapReady) return;
      bootstrapInFlight = true;
      setBootstrapLoad((current) => ({ ...current, pending: true }));
      const appliedAtStart = botsRefreshApplied.current;
      const requestedBotId = routeBotId.current;
      const requestedGroupId = routeGroupId.current;
      const requestedSpaceId = selectedSpaceId();
      const requestedSessionGeneration = currentRpcSessionGeneration();
      const requestedSelectionGeneration = currentSpaceSelectionGeneration();
      let retryAfterFinish = false;
      try {
        const bootstrap = await takeInitialBootstrap(requestedBotId, requestedGroupId);
        if (cancelled || selectedSpaceId() !== requestedSpaceId) return;
        if (bootstrap.me.userId !== userId) throw new Error(t`Could not load this chat.`);
        const routeTargetChanged =
          routeBotId.current !== requestedBotId || routeGroupId.current !== requestedGroupId;
        if (routeTargetChanged) {
          retryAfterFinish = true;
          return;
        }
        const switchedSpace =
          requestedSpaceId !== null &&
          bootstrap.me.spaceId !== requestedSpaceId &&
          Boolean(requestedBotId || requestedGroupId) &&
          hasThreadRoute(bootstrap.bots, bootstrap.groups, requestedBotId, requestedGroupId);
        const spaceHandoff = switchedSpace || (requestedSpaceId === null && fallbackRequested);
        if (switchedSpace) {
          if (!selectSpace(bootstrap.me.spaceId)) {
            bootstrapBlocked = true;
            setBootstrapLoad({
              pending: false,
              error: new Error(t`Could not load this chat.`),
            });
            return;
          }
          setVoiceStatus(null);
        } else if (requestedSpaceId !== null && bootstrap.me.spaceId !== requestedSpaceId) {
          bootstrapBlocked = true;
          setBootstrapLoad({
            pending: false,
            error: new Error(t`Could not load this chat.`),
          });
          return;
        }
        if (spaceHandoff) {
          botsRefreshEpoch.current += 1;
          archivedBotsRefreshEpoch.current += 1;
        }
        bootstrapReady = true;
        bootstrapBlocked = false;
        poll?.reschedule();
        if (requestedSpaceId === null)
          rememberImplicitRpcSpace(
            bootstrap.me.spaceId,
            requestedSessionGeneration,
            requestedSelectionGeneration,
          );
        setBootstrapMe(bootstrap.me);
        setBootstrapLoad({ pending: false, error: null });
        // List refreshes and saves own newer roster data. Context can still recover.
        if (!spaceHandoff && appliedAtStart !== botsRefreshApplied.current) return;
        const groupList = bootstrap.groups;
        setBots(bootstrap.bots);
        setBotSections(bootstrap.botSections);
        setArchivedBots(bootstrap.archivedBots);
        setArchivedGroups(bootstrap.archivedGroups);
        setGroups(groupList);
        setSpaces(bootstrap.spaces);
        setInitialBotsLoaded(true);
        void refreshHoldingSummaries();
        // A user can enter new-chat mode while initialization is pending; keep that mode intact.
        if (inNewChatRef.current) return;
        if (!requestedGroupId && bootstrap.thread) {
          bootstrappedThread.current = bootstrap.thread;
          commitSnapshot(bootstrap.thread);
          commitComputer(bootstrap.thread.computer ?? null);
          setRoutines(bootstrap.routines);
          // Member bootstrap omits routines until the private grant is available.
          setRoutinesBotId(bootstrap.thread.memberGrant ? null : (bootstrap.thread.botId ?? null));
          markOnce("rk:renderer:bots-response");
          markOnce("rk:renderer:thread-response");
        }
        // The private reader also works after its original chat is deleted.
        const pageSearch = privatePageSearch(searchParamsRef.current);
        if (
          !pageSearch &&
          bootstrap.bots.length === 0 &&
          bootstrap.archivedBots.length === 0 &&
          groupList.length === 0 &&
          bootstrap.archivedGroups.length === 0 &&
          !bootstrap.spaces.some((space) => space.hasContent)
        ) {
          navigate("/onboarding", { replace: true });
          return;
        }
        if (requestedGroupId) {
          if (!groupList.some((group) => group.id === requestedGroupId)) {
            navigate(firstThreadRoute(bootstrap.bots, groupList) + pageSearch, { replace: true });
          }
          return;
        }
        const selectedBotId = bootstrap.thread?.botId ?? bootstrap.bots[0]?.id;
        if (selectedBotId) {
          if (selectedBotId !== requestedBotId) {
            navigate(`/app/${selectedBotId}${pageSearch}`, { replace: true });
          }
        } else if (requestedBotId || groupList.length > 0) {
          navigate(firstThreadRoute(bootstrap.bots, groupList) + pageSearch, { replace: true });
        }
      } catch (error) {
        if (cancelled || selectedSpaceId() !== requestedSpaceId) return;
        bootstrapBlocked = !isRecoverableReadError(error);
        setBootstrapLoad({ pending: false, error });
        if (!fallbackRequested) {
          fallbackRequested = true;
          void refreshBots(true).catch(() => undefined);
        }
      } finally {
        bootstrapInFlight = false;
        if (retryAfterFinish && !cancelled) void initialize();
      }
    };
    retryBootstrap.current = () => void initialize();
    void initialize();
    let refreshTimer: number | undefined;
    const refreshVisibleBots = () => {
      if (document.visibilityState !== "visible") return;
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        if (!bootstrapReady) {
          if (!bootstrapBlocked) void initialize();
        } else {
          void refreshBots().catch(() => undefined);
        }
      }, 50);
    };
    // Poll skips while a refresh is in flight; focus/visibility and event-driven
    // callers still bump botsRefreshEpoch so only the latest response applies.
    // Steady-state polling runs every 30s while active and backs off to 5m when
    // unfocused or idle (paused completely while hidden) to prevent quota burn.
    poll = scheduleAdaptivePoll({
      activeMs: () => (bootstrapReady ? ROSTER_POLL_ACTIVE_MS : BOOTSTRAP_RETRY_MS),
      onWake: refreshVisibleBots,
      onTick: () => {
        if (bootstrapInFlight || (bootstrapReady && botsRefreshInFlight.current > 0)) return;
        refreshVisibleBots();
      },
    });
    return () => {
      cancelled = true;
      retryBootstrap.current = () => {};
      window.clearTimeout(refreshTimer);
      poll?.dispose();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void rpc.agentSkills
      .list()
      .then((skills) => {
        if (!cancelled) setAgentSkills(skills);
      })
      .catch(() => {
        if (!cancelled) setAgentSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshAgentSkills = useCallback(() => {
    void rpc.agentSkills
      .list()
      .then(setAgentSkills)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void refreshSettingsVoiceStatus();
  }, [refreshSettingsVoiceStatus]);

  useEffect(() => {
    const unsubSpeech = speaker.subscribe((state) => {
      setSpeakingMessageId(state.status === "idle" ? null : (state.messageId ?? null));
    });
    return () => {
      unsubSpeech();
    };
  }, []);

  const autoSpeakScope = useRef<object | null>(null);
  useLayoutEffect(() => {
    autoSpeakScope.current = {};
    return () => {
      autoSpeakScope.current = null;
    };
  }, [active?.id, botId, snapshot?.threadId, call?.startedAt]);

  useEffect(() => {
    if (!active || !snapshot || snapshot.memberGrant || snapshot.botId !== active.id) return;
    const lastBot = [...snapshot.messages].reverse().find((message) => message.role === "bot");
    const legacyServer = active.autoSpeakInherited === undefined;
    if (
      autoSpokenBotId.current !== active.id ||
      getCallSnapshot() ||
      (legacyServer && !active.autoSpeak)
    ) {
      autoSpokenBotId.current = active.id;
      autoSpoken.current = lastBot?.id ?? null;
      return;
    }
    if (snapshot.run && ["running", "queued", "leased"].includes(snapshot.run.status)) return;
    if (!lastBot || lastBot.id === autoSpoken.current) return;
    const text = speechFromBlocks(lastBot.blocks);
    if (!text) return;
    autoSpoken.current = lastBot.id;
    const generation = currentSpaceSelectionGeneration();
    const owner = committedSettingsOwner.current;
    const scope = autoSpeakScope.current;
    const playbackRevision = speaker.playbackRevision;
    const current = () => {
      const shown = snapshotRef.current;
      return (
        generation === currentSpaceSelectionGeneration() &&
        owner === committedSettingsOwner.current &&
        scope === autoSpeakScope.current &&
        activeBotId.current === active.id &&
        shown?.threadId === snapshot.threadId &&
        shown.messages.some(({ id }) => id === lastBot.id) &&
        !getCallSnapshot()
      );
    };
    const speak = () => {
      if (
        current() &&
        autoSpoken.current === lastBot.id &&
        playbackRevision === speaker.playbackRevision
      )
        void speaker.speak(text, { botId: active.id, messageId: lastBot.id, isCurrent: current });
    };
    if (legacyServer) {
      speak();
    } else {
      void createSpaceRpc(active.spaceId, current)
        .preferences.readAloudForBot({ botId: active.id })
        .then(({ enabled }) => {
          if (enabled) speak();
        })
        .catch(() => undefined);
    }
  }, [
    snapshot?.messages,
    snapshot?.run?.status,
    snapshot?.botId,
    active?.autoSpeak,
    active?.autoSpeakInherited,
    active?.id,
    call?.startedAt,
  ]);

  useEffect(() => {
    if (!active || memberGrant === null) return;
    // Opening a bot clears the manual unread flag so it can auto-read again.
    manuallyUnread.current.delete(active.id);
    const markVisibleBotRead = () => {
      markBotReadIfVisible(active.id);
    };
    markVisibleBotRead();
    window.addEventListener("focus", markVisibleBotRead);
    document.addEventListener("visibilitychange", markVisibleBotRead);
    return () => {
      window.removeEventListener("focus", markVisibleBotRead);
      document.removeEventListener("visibilitychange", markVisibleBotRead);
    };
  }, [active?.id, memberGrant, markBotReadIfVisible]);

  // Entering a conversation resets its history window; retrying the same reader does not.
  useEffect(() => {
    if (!active && !activeGroup) return;
    const pendingJump = searchParamsRef.current.get("m");
    if (!pendingJump) pinnedAroundRef.current = null;
    if (active || !pendingJump) expandedHistoryThread.current = null;
    historyEpoch.current += 1;
    setLoadingOlder(false);
    setSentMessageScroll(null);
  }, [active?.id, activeGroup?.id, draftScopeKey]);

  useEffect(() => {
    if (!active) return;
    const pendingJump = searchParamsRef.current.get("m");
    screenRequest.current += 1;
    setComputerError(null);
    setComputerErrorFromScreen(false);
    setFailedComputerRelease(null);
    const cached = isMemberChat ? undefined : computerCacheRef.current.get(active.id);
    if (cached) {
      // Paint the last-known computer instantly; refreshThread/refreshComputerScreen
      // below still run and reconcile with fresh data in the background.
      setScreenUrl(cached.screenUrl);
      commitComputer(cached.computer);
    } else {
      setScreenUrl(null);
    }
    const abort = new AbortController();
    const reader = createThreadReader(abort);
    const observeConnection = observeThreadConnection(`bot:${active.id}`, abort);
    void runThreadSubscription({
      signal: abort.signal,
      resume: reader.resume,
      onCursor: reader.onCursor,
      onStatus: (status, error) => {
        if (
          status === "recovering" &&
          reader.ownsReader() &&
          (isMemberChat ||
            (active.chatAccess?.kind === "creator" &&
              error !== undefined &&
              !isRecoverableReadError(error)))
        ) {
          commitSnapshot(null);
          setPanel(null);
          void refreshBots().catch(() => undefined);
        }
        observeConnection(status, error);
        if (status === "ready" && reader.ownsReader()) refreshDelegatedApprovals.current();
      },
      loadInitial: async () => {
        const primed = bootstrappedThread.current;
        bootstrappedThread.current = null;
        // Pending search jumps load the around-page separately; avoid replacing it with latest.
        const initial = await reader.read(
          primed?.botId === active.id && primed.memberGrant === memberGrant
            ? Promise.resolve(primed)
            : pendingJump
              ? readThreadSnapshot(abort.signal, (signal) =>
                  rpc.threads.get({ botId: active.id, includeRunActivity: true }, { signal }),
                )
              : readThreadSnapshot(abort.signal, (signal) =>
                  refreshThreadRef.current(active.id, signal),
                ),
        );
        // A mode change between the roster and the first read must also switch the draft.
        if (reader.ownsReader() && Boolean(initial.sharedChat) !== sharedChat) {
          commitSnapshot(null);
          await refreshBots();
          return initial;
        }
        // A first open supplies the grant. Hand this snapshot to the reader bound
        // to it, without another GET or a subscription with a missing grant.
        if (memberGrant === null && initial.memberGrant && reader.ownsReader()) {
          const grant = initial.memberGrant;
          abort.abort();
          bootstrappedThread.current = initial;
          setBots((current) =>
            current.map((bot) =>
              bot.id === active.id &&
              bot.chatAccess?.kind === "member" &&
              bot.chatAccess.grant === null
                ? { ...bot, threadId: initial.threadId, chatAccess: { ...bot.chatAccess, grant } }
                : bot,
            ),
          );
          return initial;
        }
        const committed = snapshotRef.current;
        if (
          reader.ownsReader() &&
          committed?.threadId === initial.threadId &&
          (committed.clearGeneration ?? 0) >= (initial.clearGeneration ?? 0)
        ) {
          setValidatedTimelineActivation(botActivation);
        }
        return initial;
      },
      loadHead: () =>
        readThreadSnapshot(abort.signal, (signal) =>
          rpc.threads.head({ botId: active.id }, { signal }),
        ),
      refresh: () =>
        reader.read(
          readThreadSnapshot(abort.signal, (signal) => refreshThreadRef.current(active.id, signal)),
        ),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor) =>
        rpc.threads.subscribe(
          {
            botId: active.id,
            cursor,
            includeRunActivity: true,
            memberGrant: memberGrant ?? undefined,
          },
          { signal: abort.signal },
        ),
      onHeartbeat: () => {
        if (reader.ownsReader()) refreshDelegatedApprovals.current();
      },
      beforeEvent: (event) => {
        reader.beforeEvent(event);
        if (isRunTerminalEvent(event) && event.runId) {
          rememberTerminalRunIds([event.runId]);
        }
      },
      applyEvent: reader.applyEvent,
      onEvent: (event, initial) => {
        if (!reader.ownsReader()) return;
        replyEventObserver.current(event);
        if (event.type === "thread.message.updated") refreshDelegatedApprovals.current();
        observePageSave(event);
        if (event.type === "run.failed") refreshHoldingTimeline((revision) => revision + 1);
        if (
          event.type === "run.queued" ||
          event.type === "run.started" ||
          event.type === "run.waiting_input" ||
          isRunTerminalEvent(event)
        ) {
          setOnHandRevision((revision) => revision + 1);
        }
        const currentBot = botsRef.current.find((bot) => bot.id === active.id);
        notifyBrowserForEvent(
          event,
          initial.threadId,
          initial.cursor,
          true,
          currentBot?.name ?? active.name,
          currentBot?.notifyOnFinish ?? false,
          false,
        );
        if (event.type === "thread.cleared") {
          if (userId) resetHoldingTimelineForBot(userId, event.spaceId, active.id, event.seq);
          if (event.seq >= (snapshotRef.current?.cursor ?? -1)) setPeerConversation(null);
        }
        if (event.type === "bot.archived") {
          void refreshBots(true).catch(() => undefined);
        } else if (
          event.type === "bot.spawned" ||
          event.type === "bot.deleted" ||
          event.type === "bot.updated" ||
          event.type === "run.started" ||
          isRunTerminalEvent(event) ||
          event.type === "thread.cleared"
        ) {
          void refreshBots().catch(() => undefined);
        }
        if (event.type === "thread.message.created") {
          const blocks = (event.payload.blocks as Array<{ kind?: string }>) ?? [];
          if (
            blocks.some(
              ({ kind }) => kind === "bot_message_sent" || kind === "bot_message_received",
            )
          ) {
            setOnHandRevision((revision) => revision + 1);
          }
          if (blocks.some((block) => block.kind === "child_bot")) {
            void refreshBots().catch(() => undefined);
          }
          if (event.payload.role === "bot") markBotReadIfVisible(active.id);
        }
        const approvalUpdate =
          (event.type === "thread.message.created" || event.type === "thread.message.updated") &&
          Array.isArray(event.payload.blocks) &&
          event.payload.blocks.some(
            (block) => block.kind === "ask" || block.kind === "mcp_approval",
          );
        if (approvalUpdate || event.type === "run.waiting_input")
          void refreshBots().catch(() => undefined);
        if (
          isRunTerminalEvent(event) ||
          event.type === "run.waiting_input" ||
          event.type === "thread.message.updated" ||
          event.type === "routine.created" ||
          event.type === "routine.fired" ||
          event.type === "routine.updated" ||
          event.type === "skill.teaching.stopped"
        ) {
          // waiting_input: reconcile ask cards if a stale post-send refresh raced SSE.
          void refreshThreadRef.current(active.id).catch(() => undefined);
        } else if (isComputerStatusEvent(event) && screenReadiness.current?.confirmed === true) {
          void refreshComputerScreenRef.current(active.id).catch(() => undefined);
        }
      },
    });
    return () => {
      abort.abort();
      // Switching back before the next chat loads must not revive this private transcript.
      if (memberGrant && snapshotRef.current?.memberGrant === memberGrant) commitSnapshot(null);
    };
  }, [
    active?.id,
    memberGrant,
    isMemberChat,
    sharedChat,
    markBotReadIfVisible,
    notifyBrowserForEvent,
    observeThreadConnection,
    draftScopeKey,
    botActivation,
    threadRetry,
  ]);

  useEffect(() => {
    if (!groupId || !activeGroup) return;
    manuallyUnread.current.delete(activeGroup.id);
    readVisibleGroups.current.delete(groupId);
    const markVisibleGroupRead = () => {
      if (
        activeGroupId.current !== groupId ||
        peerFullPageRef.current ||
        manuallyUnread.current.has(groupId) ||
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        readVisibleGroups.current.has(groupId)
      )
        return;
      readVisibleGroups.current.add(groupId);
      void setConversationUnread({ groupId }, false).catch(() => {
        readVisibleGroups.current.delete(groupId);
      });
    };
    markVisibleGroupRead();
    window.addEventListener("focus", markVisibleGroupRead);
    document.addEventListener("visibilitychange", markVisibleGroupRead);
    const pendingJump = searchParamsRef.current.get("m");
    const abort = new AbortController();
    const reader = createThreadReader(abort, (next, event) => {
      if (isComputerStatusEvent(event) && event.botId !== computerBotIdRef.current) return;
      commitComputerEvent(next, event);
    });
    void runThreadSubscription({
      signal: abort.signal,
      resume: reader.resume,
      onCursor: reader.onCursor,
      onStatus: observeThreadConnection(`group:${groupId}`, abort),
      loadInitial: () =>
        reader.read(
          pendingJump
            ? readThreadSnapshot(abort.signal, (signal) =>
                rpc.threads.get({ groupId, includeRunActivity: true }, { signal }),
              )
            : readThreadSnapshot(abort.signal, (signal) => refreshGroupThread(groupId, signal)),
        ),
      loadHead: () =>
        readThreadSnapshot(abort.signal, (signal) => rpc.threads.head({ groupId }, { signal })),
      refresh: () =>
        reader.read(
          readThreadSnapshot(abort.signal, (signal) => refreshGroupThread(groupId, signal)),
        ),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor) =>
        rpc.threads.subscribe(
          { groupId, cursor, includeRunActivity: true },
          { signal: abort.signal },
        ),
      beforeEvent: reader.beforeEvent,
      applyEvent: reader.applyEvent,
      onEvent: (event, initial) => {
        if (!reader.ownsReader()) return;
        replyEventObserver.current(event);
        if (event.type === "thread.cleared" && event.seq >= (snapshotRef.current?.cursor ?? -1)) {
          setPeerConversation(null);
        }
        const eventBot = botsRef.current.find((bot) => bot.id === event.botId);
        notifyBrowserForEvent(
          event,
          initial.threadId,
          initial.cursor,
          true,
          eventBot?.name ?? activeGroup.name,
          true,
          true,
        );
        if (
          (event.type === "thread.message.created" || event.type === "group.handoff") &&
          event.payload.role === "bot"
        ) {
          readVisibleGroups.current.delete(groupId);
          markVisibleGroupRead();
        }
        if (
          event.type === "run.started" ||
          event.type === "bot.updated" ||
          isRunTerminalEvent(event) ||
          event.type === "run.waiting_input" ||
          ((event.type === "thread.message.created" || event.type === "thread.message.updated") &&
            Array.isArray(event.payload.blocks) &&
            event.payload.blocks.some(
              (block) => block.kind === "ask" || block.kind === "mcp_approval",
            ))
        ) {
          void refreshBots().catch(() => undefined);
        }
        if (
          isRunTerminalEvent(event) ||
          event.type === "run.waiting_input" ||
          event.type === "thread.message.updated"
        ) {
          // waiting_input: reconcile ask cards if a stale post-send refresh raced SSE.
          void refreshGroupThread(groupId).catch(() => undefined);
        }
      },
    });
    return () => {
      window.removeEventListener("focus", markVisibleGroupRead);
      document.removeEventListener("visibilitychange", markVisibleGroupRead);
      abort.abort();
    };
  }, [
    activeGroup?.id,
    groupId,
    notifyBrowserForEvent,
    setConversationUnread,
    observeThreadConnection,
    draftScopeKey,
    threadRetry,
  ]);

  useLayoutEffect(() => {
    if (peerConversation || selectedHelper || !peerReadingPosition.current) return;
    const { viewport, top, scope, restore } = peerReadingPosition.current;
    peerReadingPosition.current = null;
    if (restore && viewport === messageScroll.current && scope === draftScopeKey) {
      viewport.scrollTop = top;
    }
  }, [peerConversation, selectedHelper, draftScopeKey]);

  useEffect(() => {
    const closed = hadPeerFullPage.current && !peerFullPage;
    hadPeerFullPage.current = peerFullPage;
    if (!closed) return;
    if (activeGroupId.current) {
      const id = activeGroupId.current;
      manuallyUnread.current.delete(id);
      readVisibleGroups.current.delete(id);
      if (
        !manuallyUnread.current.has(id) &&
        document.visibilityState === "visible" &&
        document.hasFocus()
      )
        void setConversationUnread({ groupId: id }, false).catch(() => undefined);
    } else if (activeBotId.current) {
      manuallyUnread.current.delete(activeBotId.current);
      markBotReadIfVisible(activeBotId.current);
    }
  }, [peerFullPage, markBotReadIfVisible, setConversationUnread]);

  const sidebarGroups = useMemo(() => {
    const sidebarSpaces =
      spaces.length > 0
        ? spaces.map((space) =>
            space.id === bootstrapMe?.spaceId ? { ...space, bots, groups, botSections } : space,
          )
        : bootstrapMe
          ? [
              {
                id: bootstrapMe.spaceId,
                name: "Personal",
                isDefault: true,
                hasContent: true,
                canRename: false,
                canDelete: false,
                bots,
                groups,
                botSections,
              },
            ]
          : [];
    return sidebarGroupsForSpaces(sidebarSpaces, query);
  }, [bootstrapMe, botSections, bots, groups, spaces, query]);

  const openSpaceChat = useCallback(
    (spaceId: string, path: string) => {
      setMobileSidebarOpen(false);
      const previousSpaceId = selectedSpaceId();
      const previousEffective = previousSpaceId ?? bootstrapMe?.spaceId;
      if (previousEffective === spaceId) {
        navigate(path);
        return;
      }
      // Changing Spaces reloads the shell under the new authorization scope.
      if (selectSpace(spaceId)) window.location.assign(path);
    },
    [bootstrapMe?.spaceId, navigate],
  );
  const flushBotOrder = useCallback(async () => {
    if (savingBotOrderRef.current) return;
    savingBotOrderRef.current = true;
    setBotOrderStatus("saving");
    try {
      while (pendingBotOrderRef.current) {
        setBotOrderStatus("saving");
        const botIds = pendingBotOrderRef.current;
        pendingBotOrderRef.current = null;
        const settleAnnouncement = pendingBotOrderAnnouncement.current;
        pendingBotOrderAnnouncement.current = null;
        if (botIds.length < 2) {
          settleAnnouncement?.(false);
          setBotOrderStatus(null);
          continue;
        }
        try {
          await rpc.bots.reorder({ botIds });
          settleAnnouncement?.(true);
          if (pendingBotOrderRef.current === null) setBotOrderStatus(null);
        } catch {
          settleAnnouncement?.(false);
          // Preserve newer user intent; otherwise read the authoritative order.
          if (pendingBotOrderRef.current === null) {
            setBotOrderStatus("unconfirmed");
            try {
              await refreshBots(false, true);
            } catch {
              // Retain unknown outcome until a later authoritative order is applied.
            }
          }
        }
      }
    } finally {
      savingBotOrderRef.current = false;
      // A reorder may have arrived while saving=true and returned early.
      if (pendingBotOrderRef.current) {
        void flushBotOrder();
      }
    }
  }, [refreshBots]);
  const reorderRosterBot = useCallback(
    (sourceId: string, targetId: string, groupBotIds: string[]) => {
      if (!bootstrapMe || !groupBotIds.includes(sourceId) || !groupBotIds.includes(targetId))
        return;
      const current = botsRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      const next = [...reordered];
      botOrderEpochRef.current += 1;
      botsRef.current = next;
      setBots(next);
      sidebarAnnouncements.start(current.find((bot) => bot.id === sourceId)?.name ?? sourceId);
      sidebarAnnouncements.target(current.find((bot) => bot.id === targetId)?.name ?? targetId);
      pendingBotOrderAnnouncement.current = sidebarAnnouncements.accept();
      pendingBotOrderRef.current = reorderableBotIds(next);
      void flushBotOrder();
    },
    [
      bootstrapMe,
      flushBotOrder,
      sidebarAnnouncements.start,
      sidebarAnnouncements.target,
      sidebarAnnouncements.accept,
    ],
  );
  const toggleSidebarSection = useCallback(
    (key: string) => {
      setCollapsedSidebarSections((previous) =>
        toggleCollapsedIdSet(previous, key, collapsedSidebarSectionsStorageKey(userId)),
      );
    },
    [userId],
  );
  const organizationState = useRef({ spaceId: bootstrapMe?.spaceId, botSections, spaces });
  organizationState.current = { spaceId: bootstrapMe?.spaceId, botSections, spaces };
  const sectionsForSpace = (spaceId: string) =>
    spaceId === organizationState.current.spaceId
      ? organizationState.current.botSections
      : (organizationState.current.spaces.find((space) => space.id === spaceId)?.botSections ?? []);
  const reportSidebarError = (error: unknown) =>
    setSidebarError(errorText(error, t`Could not update sidebar`));
  const applySections = (spaceId: string, sections: BotSection[]) => {
    botsRefreshEpoch.current += 1;
    if (spaceId === bootstrapMe?.spaceId) setBotSections(sections);
    setSpaces((current) =>
      current.map((space) => (space.id === spaceId ? { ...space, botSections: sections } : space)),
    );
  };
  const patchChatOrganization = (
    item: SidebarChatTarget,
    patch: Partial<Pick<Bot, "sectionId" | "pinned">>,
  ) => {
    botsRefreshEpoch.current += 1;
    if (item.chat.spaceId === bootstrapMe?.spaceId) {
      if (item.kind === "bot")
        setBots((current) =>
          current.map((chat) => (chat.id === item.chat.id ? { ...chat, ...patch } : chat)),
        );
      else
        setGroups((current) =>
          current.map((chat) => (chat.id === item.chat.id ? { ...chat, ...patch } : chat)),
        );
    }
    setSpaces((current) =>
      current.map((space) =>
        space.id !== item.chat.spaceId
          ? space
          : {
              ...space,
              bots:
                item.kind === "bot"
                  ? space.bots.map((chat) =>
                      chat.id === item.chat.id ? { ...chat, ...patch } : chat,
                    )
                  : space.bots,
              groups:
                item.kind === "group"
                  ? space.groups.map((chat) =>
                      chat.id === item.chat.id ? { ...chat, ...patch } : chat,
                    )
                  : space.groups,
            },
      ),
    );
  };
  const performOrganization = async (action: () => Promise<void>) => {
    if (organizationPending.current) throw new Error(t`Wait for the current change to finish`);
    organizationPending.current = true;
    setSidebarError(null);
    try {
      await action();
      // The confirmed write is already applied locally; a list refresh must not block Undo.
      void refreshBots(true).catch(() => undefined);
    } finally {
      organizationPending.current = false;
    }
  };
  const expandSection = (spaceId: string, sectionId: string | null) => {
    const key = `space:${spaceId}:${sectionId ? `section:${sectionId}` : "unassigned"}`;
    setCollapsedSidebarSections((current) =>
      current.has(key)
        ? toggleCollapsedIdSet(current, key, collapsedSidebarSectionsStorageKey(userId))
        : current,
    );
  };
  const saveChatOrganization = async (
    item: SidebarChatTarget,
    patch: Partial<Pick<Bot, "sectionId" | "pinned">>,
    remember = true,
  ) => {
    await performOrganization(async () => {
      const previous: typeof patch = {};
      if (patch.sectionId !== undefined) previous.sectionId = item.chat.sectionId;
      if (patch.pinned !== undefined) previous.pinned = item.chat.pinned;
      const context = { context: { spaceId: item.chat.spaceId } };
      if (item.kind === "bot") await rpc.bots.update({ botId: item.chat.id, ...patch }, context);
      else await rpc.groups.update({ groupId: item.chat.id, ...patch }, context);
      patchChatOrganization(item, patch);
      if (remember) organizationUndo.current = () => saveChatOrganization(item, previous, false);
    });
  };
  const moveChatToSection = async (item: SidebarChatTarget, sectionId: string | null) => {
    if (item.chat.sectionId === sectionId && !item.chat.pinned) return false;
    await saveChatOrganization(item, { sectionId, pinned: false });
    expandSection(item.chat.spaceId, sectionId);
    setSidebarNotice(item.chat.pinned ? t`Moved and unpinned` : null);
    return true;
  };
  const renameSection = async (
    section: BotSection,
    spaceId: string,
    name: string,
    remember = true,
  ) => {
    await performOrganization(async () => {
      const options = { context: { spaceId } };
      const updated = remember
        ? await rpc.botSections.update({ sectionId: section.id, name }, options)
        : await rpc.botSections.restoreName(
            { sectionId: section.id, name, expectedName: section.name },
            options,
          );
      applySections(
        spaceId,
        sectionsForSpace(spaceId).map((item) => (item.id === section.id ? updated : item)),
      );
      if (remember)
        organizationUndo.current = () => renameSection(updated, spaceId, section.name, false);
    });
  };
  const saveSectionOrder = async (spaceId: string, sectionIds: string[], remember = true) => {
    const previousIds = sectionsForSpace(spaceId).map((section) => section.id);
    await performOrganization(async () => {
      const updated = await rpc.botSections.reorder({ sectionIds }, { context: { spaceId } });
      applySections(spaceId, updated);
      if (remember)
        organizationUndo.current = () =>
          saveSectionOrder(
            spaceId,
            restoreSidebarSectionOrder(
              sectionsForSpace(spaceId).map((section) => section.id),
              previousIds,
            ),
            false,
          );
    });
  };
  const reorderSection = async (sourceId: string, targetId: string, spaceId: string) => {
    if (sourceId === targetId) return false;
    const ids = sectionsForSpace(spaceId).map((section) => section.id);
    const from = ids.indexOf(sourceId),
      to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return false;
    ids.splice(from, 1);
    ids.splice(to, 0, sourceId);
    await saveSectionOrder(spaceId, ids);
    return true;
  };
  const stepSection = async (id: string, spaceId: string, direction: number) => {
    const ids = sectionsForSpace(spaceId).map((section) => section.id);
    const targetId = ids[ids.indexOf(id) + direction];
    if (targetId) await reorderSection(id, targetId, spaceId);
  };
  const applyRemovedMemberships = (
    snapshot: RemovedBotSection,
    spaceId: string,
    restoreId: string | null,
  ) => {
    const botIds = new Set(snapshot.botIds),
      groupIds = new Set(snapshot.groupIds);
    const patchBot = <T extends { id: string; sectionId: string | null }>(chat: T): T =>
      botIds.has(chat.id) &&
      (restoreId ? chat.sectionId === null : chat.sectionId === snapshot.section.id)
        ? { ...chat, sectionId: restoreId }
        : chat;
    const patchGroup = <T extends { id: string; sectionId: string | null }>(chat: T): T =>
      groupIds.has(chat.id) &&
      (restoreId ? chat.sectionId === null : chat.sectionId === snapshot.section.id)
        ? { ...chat, sectionId: restoreId }
        : chat;
    if (spaceId === bootstrapMe?.spaceId) {
      setBots((current) => current.map(patchBot));
      setGroups((current) => current.map(patchGroup));
      setArchivedBots((current) => current.map(patchBot));
      setArchivedGroups((current) => current.map(patchGroup));
    }
    setSpaces((current) =>
      current.map((space) =>
        space.id !== spaceId
          ? space
          : { ...space, bots: space.bots.map(patchBot), groups: space.groups.map(patchGroup) },
      ),
    );
  };
  const restoreSection = async (deletion: { snapshot: RemovedBotSection; spaceId: string }) => {
    await performOrganization(async () => {
      const section = await rpc.botSections.restore(deletion.snapshot, {
        context: { spaceId: deletion.spaceId },
      });
      const sections = sectionsForSpace(deletion.spaceId);
      applySections(
        deletion.spaceId,
        sections.some((item) => item.id === section.id)
          ? sections.map((item) => (item.id === section.id ? section : item))
          : [
              ...sections.map((item) =>
                item.position >= section.position ? { ...item, position: item.position + 1 } : item,
              ),
              section,
            ].sort((a, b) => a.position - b.position),
      );
      applyRemovedMemberships(deletion.snapshot, deletion.spaceId, section.id);
      setDeletedSection((current) => (current === deletion ? null : current));
      if (organizationUndo.current === deletionUndo.current) organizationUndo.current = null;
      deletionUndo.current = null;
    });
  };
  const removeSection = async (section: BotSection, spaceId: string) => {
    await performOrganization(async () => {
      const snapshot = await rpc.botSections.remove(
        { sectionId: section.id },
        { context: { spaceId } },
      );
      applySections(
        spaceId,
        sectionsForSpace(spaceId).filter((item) => item.id !== section.id),
      );
      applyRemovedMemberships(snapshot, spaceId, null);
      expandSection(spaceId, null);
      const deletion = { snapshot, spaceId };
      setDeletedSection(deletion);
      const undo = () => restoreSection(deletion);
      deletionUndo.current = undo;
      organizationUndo.current = undo;
    });
  };
  const openSectionMenu = (
    sectionId: string,
    spaceId: string,
    element: HTMLElement,
    position: ContextMenuPosition,
  ) => {
    const section = sectionsForSpace(spaceId).find((item) => item.id === sectionId);
    if (!section) return;
    sectionMenuAnchor.current = element;
    setSectionMenu({ section, spaceId, position });
  };
  const sectionContextPress = useContextPress<HTMLButtonElement>((element, position) => {
    const { sectionId, sectionSpaceId } = element.dataset;
    if (sectionId && sectionSpaceId) openSectionMenu(sectionId, sectionSpaceId, element, position);
  });
  const rowContextPress = useContextPress<HTMLButtonElement>((element, position) => {
    if (element.dataset.rosterSpaceId !== bootstrapMe?.spaceId) return;
    const botId = element.dataset.rosterBotId,
      groupId = element.dataset.rosterGroupId;
    if (!botId && !groupId) return;
    botMenuAnchor.current = element;
    setBotMenu({ kind: botId ? "bot" : "group", id: botId ?? groupId!, position });
  });
  useEffect(() => {
    const undo = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.closest("input, textarea, [contenteditable=true]") || target.closest("[role=menu]"))
      )
        return;
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== "z" ||
        !organizationUndo.current ||
        organizationPending.current
      )
        return;
      event.preventDefault();
      const action = organizationUndo.current;
      organizationUndo.current = null;
      void action().catch((error) => {
        organizationUndo.current = action;
        setSidebarError(errorText(error, t`Could not update sidebar`));
      });
    };
    window.addEventListener("keydown", undo);
    return () => window.removeEventListener("keydown", undo);
  }, []);
  const renderNewSectionName = () =>
    newSectionTarget ? (
      <div className="pt-3 pb-0.5" data-sidebar-section-draft>
        <InlineSectionName
          key={`${newSectionTarget.chat.spaceId}:${newSectionTarget.kind}:${newSectionTarget.chat.id}`}
          existingNames={sectionsForSpace(newSectionTarget.chat.spaceId).map(
            (section) => section.name,
          )}
          onCancel={() => setNewSectionTarget(null)}
          onConfirm={async (name) => {
            const target = newSectionTarget;
            await performOrganization(async () => {
              const section = await rpc.botSections.create(
                target.kind === "bot"
                  ? { botId: target.chat.id, name }
                  : { groupId: target.chat.id, name },
                { context: { spaceId: target.chat.spaceId } },
              );
              applySections(target.chat.spaceId, [
                ...sectionsForSpace(target.chat.spaceId).filter((item) => item.id !== section.id),
                section,
              ]);
              patchChatOrganization(target, { sectionId: section.id, pinned: false });
              expandSection(target.chat.spaceId, section.id);
              setSidebarNotice(target.chat.pinned ? t`Moved and unpinned` : null);
              setNewSectionTarget((current) => (current === target ? null : current));
              organizationUndo.current = async () => {
                await removeSection(section, target.chat.spaceId);
                organizationUndo.current = null;
                setDeletedSection(null);
                await saveChatOrganization(
                  target,
                  { sectionId: target.chat.sectionId, pinned: target.chat.pinned },
                  false,
                );
              };
            });
          }}
        />
      </div>
    ) : null;
  const toggleRosterParent = useCallback(
    (botId: string) => {
      setCollapsedRosterParents((previous) =>
        toggleCollapsedIdSet(previous, botId, collapsedRosterParentsStorageKey(userId)),
      );
    },
    [userId],
  );
  const spaceQuery = query.trim();
  const showSpaceSearch = sidebarSearchFocused && spaceQuery.length > 0;

  useEffect(() => {
    if (!showSpaceSearch) {
      setSearchHits([]);
      setSearchLoading(false);
      return;
    }
    const abort = new AbortController();
    setSearchHits([]);
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      void rpc.search
        .query({ q: spaceQuery }, { signal: abort.signal })
        .then((result) => {
          if (!abort.signal.aborted) setSearchHits(result.hits);
        })
        .catch(() => {
          if (!abort.signal.aborted) setSearchHits([]);
        })
        .finally(() => {
          if (!abort.signal.aborted) setSearchLoading(false);
        });
    }, 200);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [showSpaceSearch, spaceQuery]);

  async function jumpToSearchHit(hit: SearchHit) {
    setQuery("");
    setSearchHits([]);
    const params = new URLSearchParams();
    if (hit.messageId) params.set("m", hit.messageId);
    if (hit.routineId) params.set("routine", hit.routineId);
    navigate({
      pathname: hit.groupId ? `/app/g/${hit.groupId}` : `/app/${hit.botId}`,
      search: params.toString() ? `?${params.toString()}` : undefined,
    });
  }

  async function jumpToMessage(target: {
    botId?: string;
    groupId?: string;
    messageId: string;
    attention?: boolean;
  }) {
    const threadTarget = searchHitThreadTarget(target);
    const savedGroupAtStart = target.groupId
      ? savedGroupUpdates.current.get(target.groupId)
      : undefined;
    const epoch = historyEpoch.current;
    const spaceId = selectedSpaceId() ?? groupSettingsActor.current.spaceId;
    jumpGeneration.current += 1;
    const jumpId = jumpGeneration.current;
    const snap = await rpc.threads.get({ ...threadTarget, includeRunActivity: true });
    // The epoch check drops a jump that raced a conversation clear (or a bot switch): applying
    // the fetched page would pin deleted messages that every later refresh keeps restoring.
    // jumpId drops an older jump that finished after a newer click.
    if (
      epoch !== historyEpoch.current ||
      jumpId !== jumpGeneration.current ||
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId) !== spaceId
    )
      return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    const messageId = target.attention ? (snap.attentionMessageId ?? null) : target.messageId;
    const atDispatch = reconcileBufferedThreadSnapshot(
      reconcileRefreshedThread(snapshotRef.current, snap, computerRef.current).snapshot,
    );
    const requestCursor = Math.max(
      snap.cursor,
      atDispatch?.threadId === snap.threadId ? atDispatch.cursor : -1,
    );
    // The page read must follow its target snapshot, including on a cold or cross-thread jump.
    const fetchedPage = await rpc.threads.messages({
      ...threadTarget,
      around: { messageId: messageId ?? target.messageId },
    });
    if (
      epoch !== historyEpoch.current ||
      jumpId !== jumpGeneration.current ||
      (selectedSpaceId() ?? groupSettingsActor.current.spaceId) !== spaceId
    )
      return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    const current = snapshotRef.current;
    if (target.attention && current?.threadId === snap.threadId && current.cursor > snap.cursor) {
      // Decisions can arrive while the around page is loading. Never restore stale approvals.
      if (target.groupId) await refreshGroupThread(target.groupId);
      else if (target.botId) await refreshThread(target.botId);
      return;
    }
    const savedGroup = target.groupId ? savedGroupUpdates.current.get(target.groupId) : undefined;
    const jumpSnapshot =
      savedGroup !== savedGroupAtStart ? (syncSavedGroupSnapshot(snap, savedGroup) ?? snap) : snap;
    const reconciled = reconcileRefreshedThread(current, jumpSnapshot, computerRef.current);
    reconciled.snapshot = reconcileBufferedThreadSnapshot(reconciled.snapshot);
    const page = protectThreadMessagePage(reconciled.snapshot, fetchedPage, requestCursor);
    const targetInPage =
      page !== null &&
      messageId !== null &&
      userVisibleMessages(page.messages, { includePeerReceipts: true }).some(
        (message) => message.id === messageId,
      );
    const targetInSnapshot =
      page === null &&
      messageId !== null &&
      userVisibleMessages(reconciled.snapshot.messages, { includePeerReceipts: true }).some(
        (message) => message.id === messageId,
      );
    const targetLoaded = targetInPage || targetInSnapshot;
    expandedHistoryThread.current = targetLoaded ? reconciled.snapshot.threadId : null;
    pinnedAroundRef.current =
      targetInPage && page
        ? {
            ...threadTarget,
            messageId: messageId!,
            threadId: page.threadId,
            messages: page.messages,
            olderCursor: page.olderCursor,
          }
        : null;
    if (targetLoaded) initiallyScrolledThread.current = reconciled.snapshot.threadId;
    commitSnapshot({
      ...reconciled.snapshot,
      messages: targetInPage && page ? page.messages : reconciled.snapshot.messages,
      olderCursor: targetInPage && page ? page.olderCursor : reconciled.snapshot.olderCursor,
    });
    const grant = reconciled.snapshot.memberGrant;
    if (threadTarget.botId && !reconciled.snapshot.sharedChat) {
      if (!grant) commitComputer(reconciled.computer);
      // Don't block parent-scroll on routines metadata; a list failure must not abort the jump.
      void rpc.routines
        .list({ botId: threadTarget.botId, ...(grant && { memberGrant: grant }) })
        .then((routines) => {
          if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
          if (
            activeBotId.current !== threadTarget.botId ||
            snapshotRef.current?.memberGrant !== grant
          )
            return;
          setRoutines(routines);
          setRoutinesBotId(threadTarget.botId);
        })
        .catch(() => undefined);
    } else {
      commitComputer(null);
      setRoutines([]);
      setRoutinesBotId(null);
    }
    if (targetLoaded) {
      // The transcript owns the scroll: it retries until the pinned row is
      // mounted and unfollows the tail, so live commits cannot cancel it.
      setScrollRequest({ messageId: messageId!, nonce: jumpId });
    } else {
      window.requestAnimationFrame(() => {
        if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
        const element = messageScroll.current;
        if (element) {
          element.scrollTop = element.scrollHeight;
          initiallyScrolledThread.current = reconciled.snapshot.threadId;
        }
      });
    }
  }

  // The routine panel copies a routine's data into local draft state at click time
  // rather than deriving it from `active`, so it goes stale across a bot switch —
  // without this, Save on bot B could silently update bot A's routine.
  useEffect(() => {
    resetRoutineEditor(null);
    setDeleteRoutineTarget(null);
    setPanelState((current) => (current === "routine" ? null : current));
  }, [active?.id, resetRoutineEditor]);

  const routineDeepLink = searchParams.get("routine");
  const messageDeepLink = searchParams.get("m");
  const attentionDeepLink = searchParams.get("attention") === "1";

  useEffect(() => {
    if (inGroup || !active || !routineDeepLink || (isMemberChat && !privateGrant)) return;
    if (routinesBotId !== active.id) {
      if (!privateGrant) return;
      const abort = new AbortController();
      const botId = active.id;
      void rpc.routines
        .list({ botId, memberGrant: privateGrant }, { signal: abort.signal })
        .then((rows) => {
          if (abort.signal.aborted || snapshotRef.current?.memberGrant !== privateGrant) return;
          setRoutines(rows);
          setRoutinesBotId(botId);
        })
        .catch(() => undefined);
      return () => abort.abort();
    }
    setPrivatePanel(privateGrant);
    const routine = routines.find((item) => item.id === routineDeepLink);
    if (routine) {
      resetRoutineEditor(routine);
      setPanel("routine");
    } else {
      setPanel("computer");
    }
    const next = new URLSearchParams(searchParamsRef.current);
    next.delete("routine");
    panelSearch.current.setSearchParams(next, { replace: true });
  }, [
    active?.id,
    inGroup,
    isMemberChat,
    privateGrant,
    resetRoutineEditor,
    routines,
    routinesBotId,
    routineDeepLink,
  ]);

  // Routine metadata refreshes must not restart a pending message-page read.
  useEffect(() => {
    if (!messageDeepLink || (inGroup ? !groupId || !activeGroup : !active)) return;
    let current = true;
    let pending = true;
    const target = inGroup ? { groupId: groupId! } : { botId: active!.id };
    const request = jumpToMessage({
      ...target,
      messageId: messageDeepLink,
      attention: attentionDeepLink,
    });
    const generation = jumpGeneration.current;
    void request
      .catch(() => undefined)
      .finally(() => {
        pending = false;
        const params = searchParamsRef.current;
        if (
          !current ||
          params.get("m") !== messageDeepLink ||
          (params.get("attention") === "1") !== attentionDeepLink ||
          (inGroup
            ? activeGroupId.current !== target.groupId
            : activeBotId.current !== target.botId)
        )
          return;
        // Preserve query changes made while this one-shot jump was loading.
        const next = new URLSearchParams(params);
        next.delete("m");
        next.delete("attention");
        panelSearch.current.setSearchParams(next, { replace: true });
      });
    return () => {
      current = false;
      if (pending && jumpGeneration.current === generation) jumpGeneration.current += 1;
    };
  }, [
    active?.id,
    activeGroup?.id,
    groupId,
    inGroup,
    draftScopeKey,
    messageDeepLink,
    attentionDeepLink,
  ]);
  const activeSnapshot = inNewChat
    ? null
    : inGroup
      ? snapshot?.groupId === groupId
        ? snapshot
        : null
      : snapshot?.botId === active?.id && snapshot?.memberGrant === memberGrant
        ? snapshot
        : null;
  const [replyAnnouncement, stopReplyAnnouncements, observeReplyEvent] = useReplyAnnouncements(
    JSON.stringify([
      settingsOwnerKey,
      bootstrapMe?.spaceId,
      currentSpaceSelectionGeneration(),
      activeSnapshot?.threadId,
    ]),
    activeSnapshot,
    peerFullPage ||
      Boolean(call && call.botId === active?.id) ||
      mobileSidebarOpen ||
      bootstrapLoad.pending ||
      Boolean(bootstrapLoad.error),
  );
  useLayoutEffect(() => {
    replyEventObserver.current = observeReplyEvent;
    return () => {
      replyEventObserver.current = () => {};
    };
  }, [observeReplyEvent]);
  useLayoutEffect(() => {
    const sessionId = session.data?.session.id;
    const targetId = groupId ?? botId;
    if (
      !userId ||
      !sessionId ||
      !targetId ||
      !draftScopeKey ||
      !activeSnapshot ||
      bootstrapMe?.userId !== userId ||
      bootstrapLoad.pending ||
      bootstrapLoad.error ||
      inNewChat ||
      peerFullPage ||
      (groupId ? activeSnapshot.groupId !== groupId : activeSnapshot.botId !== botId)
    )
      return;
    const selectionId = selectedSpaceId();
    const selectionGeneration = currentSpaceSelectionGeneration();
    if (selectionId && selectionId !== bootstrapMe.spaceId) return;
    const owner = settingsOwner;
    const target = {
      apiOrigin: window.location.origin,
      userId,
      sessionId,
      spaceId: bootstrapMe.spaceId,
      selectionId,
      selectionGeneration,
      targetKind: groupId ? ("group" as const) : ("bot" as const),
      targetId,
      sharedChat,
      threadId: activeSnapshot.threadId,
    };
    const isCurrent = () =>
      committedSettingsOwner.current === owner &&
      selectedSpaceId() === selectionId &&
      currentSpaceSelectionGeneration() === selectionGeneration &&
      routeBotId.current === botId &&
      routeGroupId.current === groupId &&
      snapshotRef.current?.threadId === target.threadId;
    const blocked = sendingRef.current || Boolean(call) || Boolean(recordingSkill);
    if (!isCurrent()) return;
    rememberVerifiedComposerRecoveryTarget(target, draftScopeKey, blocked);
    restoreRejectedComposerDraft(target, draftScopeKey, !blocked, isCurrent);
  }, [
    activeSnapshot,
    bootstrapMe,
    bootstrapLoad,
    session.data?.session.id,
    userId,
    draftScopeKey,
    sharedChat,
    botId,
    groupId,
    inNewChat,
    peerFullPage,
    settingsOwner,
    sending,
    call,
    recordingSkill,
  ]);
  // Keep the armed reply even when its parent leaves the loaded page: the
  // server resolves a paged-out target and degrades a deleted one to a plain
  // reply instead of failing the send.
  const activeReplyTarget = replyTarget;
  const activeReplyQuote = replyTarget ? replyQuote : null;
  const clearReply = useCallback(() => {
    if (replyTarget?.id.startsWith("subagent:")) setSendError(null);
    updateComposerDraft({ replyTarget: null, replyQuote: null });
  }, [replyTarget, updateComposerDraft]);
  const currentRuns = activeThreadRuns(activeSnapshot);
  const answerableAskMessageId = latestAnswerableAskMessageId(activeSnapshot);
  const answerableApprovalMessageIds = useMemo(
    () => new Set(activeSnapshot?.answerableApprovalMessageIds),
    [activeSnapshot?.answerableApprovalMessageIds],
  );
  const composerRunning = currentRuns.some((run) => isActive(run.status));
  // A bot can introduce itself before the user sends their first message.
  const canOfferTemplateExample =
    !inGroup &&
    activeSnapshot?.olderCursor === null &&
    !activeSnapshot.messages.some((message) => message.role === "user");
  const exampleTarget = useMemo(
    () => ({
      scope: creationScope,
      key: draftScopeKey,
      botId: active?.id,
      blocked:
        !canOfferTemplateExample || peerFullPage || Boolean(recordingSkill) || composerRunning,
    }),
    [
      creationScope,
      draftScopeKey,
      active?.id,
      canOfferTemplateExample,
      peerFullPage,
      recordingSkill,
      composerRunning,
    ],
  );
  const committedExampleTarget = useRef<typeof exampleTarget | null>(null);
  useLayoutEffect(() => {
    committedExampleTarget.current = exampleTarget;
    return () => {
      if (committedExampleTarget.current === exampleTarget) committedExampleTarget.current = null;
    };
  }, [exampleTarget]);
  const templateExample =
    active && canOfferTemplateExample
      ? creationScope.examples.read(creationScope.scopeKey, active.id)
      : null;
  function insertTemplateExample() {
    if (!templateExample) return;
    creationScope.examples.insert(
      creationScope.scopeKey,
      templateExample.botId,
      templateExample.exampleNonce,
      (text) =>
        insertEmptyComposerDraft(
          exampleTarget.key,
          text,
          () =>
            committedExampleTarget.current === exampleTarget &&
            exampleTarget.scope.scopeCurrent() &&
            exampleTarget.botId === templateExample.botId &&
            !exampleTarget.blocked &&
            !sendingRef.current,
        ),
    );
    refreshTemplateExample((value) => value + 1);
  }

  const memoryCleanupScope =
    activeSnapshot &&
    (activeGroupId.current
      ? activeSnapshot.groupId === activeGroupId.current
      : activeSnapshot.botId === activeBotId.current)
      ? JSON.stringify([
          groupSettingsActor.current.userId,
          selectedSpaceId() ?? groupSettingsActor.current.spaceId,
          activeSnapshot.threadId,
        ])
      : undefined;
  const showMemoryCleanupNotice = useCallback(
    (scope: string, immediate: boolean, provisional = false) => {
      if (
        !immediate &&
        dismissedMemoryCleanupNotices.current.has(JSON.stringify([scope, provisional]))
      )
        return;
      setMemoryCleanupNotices((current) => {
        const previous = current[scope];
        if (previous && !immediate && previous.provisional === provisional) return current;
        return {
          ...current,
          [scope]: {
            message:
              previous && !immediate
                ? previous.message
                : immediate
                  ? t`Messages cleared. External memory cleanup could not be confirmed.`
                  : t`External memory cleanup could not be confirmed.`,
            provisional,
          },
        };
      });
    },
    [t],
  );
  useEffect(() => {
    if (!memoryCleanupScope || !activeSnapshot) return;
    if (
      !pendingMemoryCleanupClears.has(memoryCleanupScope) &&
      (activeSnapshot.memoryCleanupUnconfirmed || activeSnapshot.memoryCleanupPending)
    ) {
      showMemoryCleanupNotice(memoryCleanupScope, false, !activeSnapshot.memoryCleanupUnconfirmed);
    } else if (
      activeSnapshot.memoryCleanupPending === false &&
      !activeSnapshot.memoryCleanupUnconfirmed
    ) {
      dismissedMemoryCleanupNotices.current.delete(JSON.stringify([memoryCleanupScope, true]));
      setMemoryCleanupNotices((current) => {
        if (!current[memoryCleanupScope]?.provisional) return current;
        const next = { ...current };
        delete next[memoryCleanupScope];
        return next;
      });
    }
  }, [
    activeSnapshot?.memoryCleanupUnconfirmed,
    activeSnapshot?.memoryCleanupPending,
    activeSnapshot?.memoryCleanupCursor,
    memoryCleanupScope,
    pendingMemoryCleanupClears,
    showMemoryCleanupNotice,
  ]);
  const runError = threadRunError(activeSnapshot, dismissedRunErrorIds);
  const cleanupNotice = memoryCleanupScope ? memoryCleanupNotices[memoryCleanupScope] : undefined;
  const cleanupError =
    cleanupNotice &&
    !sendError &&
    !runError &&
    !composerDraft.deliveryNotice &&
    (!cleanupNotice.provisional ||
      activeSnapshot?.memoryCleanupPending ||
      activeSnapshot?.memoryCleanupUnconfirmed)
      ? cleanupNotice.message
      : null;
  const displayedRunError = !sendError && !composerDraft.deliveryNotice ? runError : null;
  const displayedRunErrorId = displayedRunError ? (activeSnapshot?.run?.id ?? null) : null;
  const handleRunErrorPresented = useCallback((runId: string) => {
    rememberSeenRunErrorId(runId);
  }, []);
  const threadTarget = inGroup ? `group:${groupId}` : `bot:${active?.id}`;
  const currentThreadConnection =
    threadConnection?.target === threadTarget ? threadConnection : null;
  const threadDisconnected =
    !inNewChat &&
    (currentThreadConnection?.status === "recovering" ||
      currentThreadConnection?.status === "failed");
  const threadReadPending =
    !currentThreadConnection || currentThreadConnection.status === "loading";
  const transcriptCache = botTranscriptCache.current;
  const cachedThread =
    !activeSnapshot &&
    !isMemberChat &&
    !messageDeepLink &&
    active &&
    bootstrapMe?.userId === userId &&
    active.spaceId === bootstrapMe?.spaceId &&
    transcriptCache?.owner === clearReceiptOwnerKey() &&
    threadReadPending
      ? transcriptCache.threads.get(threadTarget)
      : undefined;
  const cachedTranscript =
    cachedThread && "threadId" in cachedThread && cachedThread.threadId === active?.threadId
      ? cachedThread
      : undefined;
  const visibleThreadMessages = activeSnapshot?.messages ?? cachedTranscript?.messages;
  const transcriptMessages = useMemo(
    () =>
      conversationMessages(
        userVisibleMessages(visibleThreadMessages ?? [], { includePeerReceipts: true }),
      ),
    [visibleThreadMessages],
  );
  const transcriptBotId = inGroup ? undefined : active?.id;
  const peerReplyTimes = useMemo(
    () =>
      transcriptBotId ? peerReceiptReplyTimes(transcriptMessages, transcriptBotId) : undefined,
    [transcriptBotId, transcriptMessages],
  );
  const readDelegatedApprovals = useCallback(
    (dispatchMessageIds: string[], signal: AbortSignal) =>
      active?.id
        ? rpc.threads.delegatedApprovals({ botId: active.id, dispatchMessageIds }, { signal })
        : Promise.resolve([]),
    [active?.id],
  );
  const { byDispatch: delegatedApprovals, refresh: refreshDelegated } = useDelegatedApprovals(
    !inGroup && session.data?.session.id && draftScopeKey && activeSnapshot?.threadId
      ? JSON.stringify([
          draftScopeKey,
          session.data?.session.id,
          currentSpaceSelectionGeneration(),
          activeSnapshot.threadId,
        ])
      : undefined,
    transcriptMessages,
    readDelegatedApprovals,
  );
  const readReplyChain = useCallback(
    (messageId: string, before: number | undefined, signal: AbortSignal) =>
      rpc.threads.replyChain(
        { ...(groupId ? { groupId } : { botId: transcriptBotId! }), messageId, before },
        { signal },
      ),
    [groupId, transcriptBotId],
  );
  const chainScope =
    draftScopeKey && activeSnapshot && session.data?.session.id
      ? JSON.stringify([
          draftScopeKey,
          session.data.session.id,
          currentSpaceSelectionGeneration(),
          activeSnapshot.threadId,
          activeSnapshot.clearGeneration,
          activeSnapshot.memberGrant,
        ])
      : undefined;
  const chain = useReplyChain(
    chainScope,
    activeSnapshot?.threadId,
    activeSnapshot?.messages,
    readReplyChain,
  );
  const chainReturn = useRef<{ scope: string; top: number } | undefined>(undefined);
  const openReplyChain = useCallback(
    (id: string) => {
      if (!chainScope) return;
      chainReturn.current = { scope: chainScope, top: messageScroll.current?.scrollTop ?? 0 };
      chain.open(id);
    },
    [chainScope, chain.open],
  );
  useLayoutEffect(() => {
    if (!chain.active) chainReturn.current = undefined;
  }, [chain.active]);
  const displayMessages = useMemo(
    () =>
      chain.active
        ? conversationMessages(chain.messages)
        : inGroup || showBotMessages
          ? transcriptMessages
          : withoutPeerReceipts(transcriptMessages, new Set(delegatedApprovals.keys())),
    [
      chain.active,
      chain.messages,
      delegatedApprovals,
      inGroup,
      showBotMessages,
      transcriptMessages,
    ],
  );
  useLayoutEffect(() => {
    if (
      chain.active &&
      scrollRequest &&
      !chain.messages.some((m) => m.id === scrollRequest.messageId)
    )
      chain.close();
  }, [chain.active, chain.messages, chain.close, scrollRequest]);
  const activeHelper = selectedHelper ? findSubagent(displayMessages, selectedHelper) : undefined;
  useLayoutEffect(() => {
    if (helperSelection && !activeHelper) setHelperSelection(null);
  }, [helperSelection, activeHelper]);
  const prepareConversationPanel = useCallback(
    (rememberScroll: boolean) => {
      const viewport = messageScroll.current;
      if (!selectedHelper && !peerConversation && viewport && draftScopeKey && rememberScroll) {
        peerReadingPosition.current = {
          viewport,
          top: viewport.scrollTop,
          scope: draftScopeKey,
          restore: true,
        };
      }
      revealChatPanel();
      setPanel(null);
    },
    [selectedHelper, peerConversation, draftScopeKey, revealChatPanel, setPanel],
  );
  const subagentDetails = useMemo<SubagentDetails>(
    () => ({
      active: activeHelper,
      inline: !panelVisible,
      stop: async (target) => {
        const current = () =>
          (target.groupId
            ? activeGroupId.current === target.groupId
            : !activeGroupId.current && activeBotId.current === target.botId) &&
          snapshotRef.current?.threadId === target.threadId &&
          !snapshotRef.current.memberGrant;
        if (!current()) return;
        try {
          await rpc.threads.stopSubagent(target);
        } catch (error) {
          if (current()) setSendError(errorText(error, t`Failed to stop`));
        }
      },
      // The final message replaces the transient card and its DOM node.
      trackTrigger: (button) => {
        if (button) peerTrigger.current = button;
      },
      toggle: (selection) => {
        if (!selection) {
          closeConversationPanel();
          return;
        }
        prepareConversationPanel(isDesktop);
        setHelperSelection({ ...selection, activation: botActivation });
      },
    }),
    [
      activeHelper,
      panelVisible,
      t,
      closeConversationPanel,
      prepareConversationPanel,
      isDesktop,
      botActivation,
    ],
  );
  useLayoutEffect(() => {
    refreshDelegatedApprovals.current = refreshDelegated;
    return () => {
      refreshDelegatedApprovals.current = () => {};
    };
  }, [refreshDelegated]);
  const answerDelegated = useCallback(async (approval: DelegatedApproval, action: string) => {
    const botId = activeBotId.current;
    if (!botId || activeGroupId.current) return;
    try {
      await rpc.threads.answerDelegatedApproval({
        botId,
        dispatchMessageId: approval.dispatchMessageId,
        runId: approval.runId,
        messageId: approval.messageId,
        effectId: approval.effectId,
        action: DelegatedApprovalAction.parse(action),
        clientNonce: newClientNonce(),
      });
    } finally {
      refreshDelegatedApprovals.current();
    }
  }, []);
  const transcriptMembers = activeSnapshot?.members ?? activeGroup?.members;
  const groupReplyTimes = useGroupPeerReplies(
    inGroup && groupId && bootstrapMe?.spaceId && session.data?.session.id
      ? { groupId, spaceId: bootstrapMe.spaceId, sessionId: session.data.session.id }
      : undefined,
    transcriptMessages,
    transcriptMembers?.map(({ botId }) => botId),
  );
  const pageProjection = useMemo(() => projectPageCards(displayMessages), [displayMessages]);
  const transcriptArtifactTarget = useMemo<ArtifactTarget>(
    () => (inGroup ? { groupId: groupId ?? "" } : { botId: active?.id ?? "" }),
    [active?.id, groupId, inGroup],
  );
  const canSpeakBot = (id?: string) =>
    Boolean(
      voiceStatus?.ready ||
        (voiceStatus?.configured &&
          (id === undefined || id === active?.id
            ? active?.voiceId
            : bots.find((bot) => bot.id === id)?.voiceId)),
    );
  const resolveTranscriptBot = useCallback(
    (botId: string) => {
      const bot = bots.find((candidate) => candidate.id === botId);
      if (bot) return bot;
      return transcriptMembers?.find((member) => member.botId === botId);
    },
    [bots, transcriptMembers],
  );
  const status = selectRunStatus(
    activeSnapshot,
    currentRuns,
    currentThreadConnection?.status === "recovering" ||
      currentThreadConnection?.status === "failed",
  );
  const timelineBotId = activeSnapshot?.memberGrant ? undefined : activeSnapshot?.botId;
  const timelineThreadId = activeSnapshot?.threadId;
  const timelineRunId = activeSnapshot?.run?.id;
  const timelineRunStatus = activeSnapshot?.run?.status;
  const timelineClearGeneration = activeSnapshot?.clearGeneration ?? 0;
  const readHoldingTimeline = useCallback(
    async (
      scope: string,
      id: string,
      options: {
        before?: { cursor: string | number; clearEventSeq: number };
        activeRunId?: string;
        signal?: AbortSignal;
      },
    ) => {
      const generation = holdingTimelineGeneration.current;
      const { signal, ...conversation } = options;
      const failureCursor = holdingFailureCursor.current;
      const afterFailureSeq =
        !options.before && failureCursor?.scope === scope ? failureCursor.seq : undefined;
      const {
        events,
        clearEventSeq = -1,
        clearGeneration = 0,
        olderRunCursor = null,
        latestHistoryEventSeq,
        latestHistoryRunIds,
        failureEventSeq,
        moreFailures,
      } = await rpc.holdings.timeline(
        { botId: id, conversation: { ...conversation, afterFailureSeq } },
        { signal },
      );
      if (
        signal?.aborted ||
        panelStorageKeyRef.current !== scope ||
        holdingTimelineGeneration.current !== generation
      )
        return;
      if (!options.before && failureEventSeq !== undefined) {
        holdingFailureCursor.current = { scope, seq: failureEventSeq };
      }
      setHoldingTimeline((previous) => {
        const current = previous?.scope === scope ? previous : undefined;
        if (current && current.clearEventSeq > clearEventSeq) return current;
        const sameHistory = current?.clearEventSeq === clearEventSeq;
        const byId = new Map((sameHistory ? current.events : []).map((event) => [event.id, event]));
        const joinsHistory =
          olderRunCursor === null ||
          (typeof olderRunCursor === "number"
            ? olderRunCursor <= (current?.latestHistoryEventSeq ?? -1)
            : (latestHistoryRunIds?.some((id) => current?.latestHistoryRunIds.includes(id)) ??
              byId.has(olderRunCursor)));
        for (const event of events) {
          const known = byId.get(event.id);
          const freshness = (event.updatedAt ?? "").localeCompare(known?.updatedAt ?? "");
          if (
            !known ||
            freshness > 0 ||
            (freshness === 0 &&
              (event.status === "failed" || (!options.before && known.status !== "failed")))
          )
            byId.set(event.id, event);
        }
        const preserveCursor =
          sameHistory &&
          (options.before ? options.before.cursor !== current.olderRunCursor : joinsHistory);
        return {
          scope,
          clearEventSeq,
          clearGeneration,
          events: [...byId.values()],
          olderRunCursor: preserveCursor ? current.olderRunCursor : olderRunCursor,
          latestHistoryEventSeq: latestHistoryEventSeq ?? current?.latestHistoryEventSeq ?? -1,
          latestHistoryRunIds: latestHistoryRunIds ?? current?.latestHistoryRunIds ?? [],
        };
      });
      return { events, moreFailures };
    },
    [],
  );
  const refreshHoldingTimelinePage = useRef<((activeRunId?: string) => void) | null>(null);
  useEffect(() => {
    if (inGroup || !panelStorageKey || !timelineBotId || !timelineThreadId || !rpc.holdings) return;
    const scope = panelStorageKey;
    const id = timelineBotId;
    const controller = new AbortController();
    let activeRunId: string | undefined;
    let pending = false;
    let queued = false;
    async function load() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      do {
        queued = false;
        try {
          const result = await readHoldingTimeline(scope, id, {
            activeRunId,
            signal: controller.signal,
          });
          queued ||= Boolean(result?.moreFailures);
        } catch {
          // Keep the last successful projection while the connection recovers.
        }
      } while (queued && !controller.signal.aborted);
      pending = false;
    }
    refreshHoldingTimelinePage.current = (runId) => {
      activeRunId = runId;
      // A run can start or finish while a read is in flight. Read the latest
      // state once that request settles, keeping the chat's request alive.
      queued = true;
      void load();
    };
    const poll = scheduleAdaptivePoll({
      activeMs: PANEL_POLL_ACTIVE_MS,
      onTick: () => void load(),
      refreshOnWakeIfStale: true,
    });
    return () => {
      refreshHoldingTimelinePage.current = null;
      controller.abort();
      cancelOlderHoldingRuns(scope);
      poll.dispose();
    };
  }, [
    inGroup,
    panelStorageKey,
    timelineBotId,
    timelineThreadId,
    readHoldingTimeline,
    cancelOlderHoldingRuns,
  ]);
  useEffect(() => {
    refreshHoldingTimelinePage.current?.(timelineRunId);
  }, [
    inGroup,
    panelStorageKey,
    timelineBotId,
    timelineThreadId,
    timelineRunId,
    timelineRunStatus,
    timelineClearGeneration,
    onHandRevision,
    holdingTimelineRevision,
  ]);
  const currentHoldingTimeline =
    activeSnapshot &&
    validatedTimelineActivation === botActivation &&
    holdingTimeline?.scope === panelStorageKey &&
    holdingTimeline.clearGeneration >= timelineClearGeneration
      ? holdingTimeline
      : undefined;
  const oldestLoadedMessage =
    activeSnapshot?.olderCursor != null ? activeSnapshot.messages[0]?.createdAt : undefined;
  const holdingActivity = useMemo(
    () =>
      currentHoldingTimeline?.events.filter(
        (event) =>
          !oldestLoadedMessage || event.status !== "failed" || event.at >= oldestLoadedMessage,
      ),
    [currentHoldingTimeline, oldestLoadedMessage],
  );
  const holdingItems = currentOnHand?.items;
  const progressRows = useMemo(
    () =>
      holdingProgress(
        holdingItems ?? [],
        holdingActivity ?? [],
        transcriptMessages,
        peerReplyTimes,
      ),
    [holdingItems, holdingActivity, transcriptMessages, peerReplyTimes],
  );
  const floatingProgress = !inGroup && !inNewChat && !peerFullPage && layout.chatWidth >= 1100;
  const progressView = useHoldingProgressView(panelStorageKey, progressRows, holdingItems);
  const progressCard =
    active && !inGroup && !inNewChat ? (
      <HoldingProgressCard
        key={active.id}
        view={progressView}
        botName={active.name}
        className={
          floatingProgress
            ? "absolute end-6 top-[74px] z-10 max-h-[calc(100%_-_98px)] w-[316px] overflow-y-auto"
            : undefined
        }
        onOpenItem={requestOnHand}
        onOpenAsk={(itemId) => {
          const message = transcriptMessages.find(({ id }) => id === answerableAskMessageId);
          if (
            message &&
            holdingActivity?.some(
              (event) => event.itemId === itemId && event.runId === message.runId,
            )
          ) {
            setPanel(null);
            void jumpToMessage({ botId: active.id, messageId: message.id }).catch(() => undefined);
          } else requestOnHand(itemId);
        }}
        onOpenSession={openHoldingSession}
        onOpenList={
          floatingProgress
            ? () => {
                setOnHandSelection(undefined);
                setPanel("on-hand");
              }
            : undefined
        }
      />
    ) : null;
  const loadOlderHoldingRuns = useCallback(async () => {
    const before = currentHoldingTimeline?.olderRunCursor;
    if (
      !panelStorageKey ||
      !timelineBotId ||
      !currentHoldingTimeline ||
      before == null ||
      olderHoldingRequest.current
    )
      return false;
    const request = { scope: panelStorageKey, controller: new AbortController() };
    olderHoldingRequest.current = request;
    setLoadingHoldingScope(panelStorageKey);
    try {
      const result = await readHoldingTimeline(panelStorageKey, timelineBotId, {
        before: { cursor: before, clearEventSeq: currentHoldingTimeline.clearEventSeq },
        signal: request.controller.signal,
      });
      const loaded = new Set(currentHoldingTimeline.events.map(({ id }) => id));
      return result?.events.some(({ id }) => !loaded.has(id)) ?? false;
    } catch {
      // Leave the current page visible so an interrupted read can be retried.
      return false;
    } finally {
      if (olderHoldingRequest.current === request) {
        olderHoldingRequest.current = null;
        setLoadingHoldingScope(null);
      }
    }
  }, [currentHoldingTimeline, panelStorageKey, timelineBotId, readHoldingTimeline]);
  const statusLabel = useRunStatusLabel(status);
  const statusBot = status && resolveTranscriptBot(status.run.botId);
  const workingItemId =
    status && holdingActivity?.find(({ runId }) => runId === status.run.id)?.itemId;
  const workingItem = workingItemId
    ? currentOnHand?.items?.find(({ id }) => id === workingItemId)
    : undefined;
  const item = workingItem?.title;
  const holdingReplyLanded =
    workingItemId &&
    transcriptMessages.some(
      ({ role, id, runId, blocks }) =>
        role === "bot" &&
        runId === status?.run.id &&
        !id.startsWith("progress:") &&
        blocks.some((block) => block.kind === "text" && block.text.trim()),
    );
  const workingStatus =
    status && statusLabel && !holdingReplyLanded
      ? {
          runId: status.run.id,
          startedAt: status.run.startedAt ?? status.run.createdAt,
          label: item ? t`Working on ${item}` : statusLabel,
          holding: workingItem,
          bot: {
            botId: status.run.botId,
            color: statusBot?.color ?? FALLBACK_BOT_COLOR,
            name: statusBot?.name,
            status: status.run.status,
          } satisfies GroupAvatarMember,
        }
      : undefined;
  const quotaWaits = currentRuns.flatMap((run) => {
    if (run.status !== "waiting_limit" || !run.quotaWaitUntil) return [];
    const bot = resolveTranscriptBot(run.botId);
    const time = formatMessageTime(run.quotaWaitUntil, i18n.locale || "en");
    if (!time) return [];
    return [
      {
        id: run.id,
        bot: { botId: run.botId, color: bot?.color ?? FALLBACK_BOT_COLOR, name: bot?.name },
        label: run.quotaWaitForComputer
          ? t`Waiting for the computer before retrying.`
          : t`Model limit reached. Resuming at ${time}.`,
      },
    ];
  });
  const resolveTranscriptMemberName = useCallback(
    (botId: string | undefined) => memberName(transcriptMembers, botId),
    [transcriptMembers],
  );
  const replyTargetName =
    replyableSubagent(activeReplyTarget)?.name ??
    (activeReplyTarget
      ? activeReplyTarget.role === "user"
        ? (activeReplyTarget.teammate ?? t`You`)
        : (resolveTranscriptMemberName(activeReplyTarget.botId) ?? active?.name ?? t`Bot`)
      : undefined);
  const composerMentionTargets = useMemo(
    () =>
      buildComposerMentionOptions({
        query: "",
        includeEveryone: inGroup || (inNewChat && pendingChat.botIds.length > 1),
        currentGroupId: groupId,
        bots: bots
          .filter((bot) => bot.chatAccess?.kind !== "member")
          .map((bot) => ({ id: bot.id, name: bot.name, color: bot.color })),
        groups: groups.map((group) => ({ id: group.id, name: group.name })),
        routines: mentionRoutines.map((routine) => ({
          id: routine.id,
          name: routine.name,
          crons: routine.crons,
          botId: routine.botId,
          botName: routine.botName,
        })),
        connectors: mentionConnectors,
      }),
    [
      bots,
      groupId,
      groups,
      inGroup,
      inNewChat,
      pendingChat.botIds.length,
      mentionConnectors,
      mentionRoutines,
    ],
  );
  const shellReady =
    Boolean(bootstrapMe) &&
    initialBotsLoaded &&
    (inNewChat ||
      (inGroup
        ? Boolean(activeGroup && activeSnapshot)
        : bots.length === 0 || Boolean(active && activeSnapshot)));
  const refreshThreadRef = useRef(refreshThread);
  refreshThreadRef.current = refreshThread;
  const refreshComputerScreenRef = useRef(refreshComputerScreen);
  refreshComputerScreenRef.current = refreshComputerScreen;
  const refreshGroupThreadRef = useRef(refreshGroupThread);
  refreshGroupThreadRef.current = refreshGroupThread;
  const loadOlderMessagesRef = useRef(loadOlderMessages);
  loadOlderMessagesRef.current = loadOlderMessages;
  const jumpToMessageRef = useRef(jumpToMessage);
  jumpToMessageRef.current = jumpToMessage;

  const mentionBotsKey = useMemo(
    () => bots.map((bot) => `${bot.id}:${bot.name}`).join(","),
    [bots],
  );
  const botsForMentionsRef = useRef(bots);
  botsForMentionsRef.current = bots;

  useEffect(() => {
    const bots = botsForMentionsRef.current.filter((bot) => bot.chatAccess?.kind !== "member");
    if (!initialBotsLoaded || bots.length === 0) {
      setMentionRoutines([]);
      setMentionConnectors([]);
      return;
    }
    let cancelled = false;
    const botNameById = new Map(bots.map((bot) => [bot.id, bot.name]));
    void Promise.all(
      bots.map((bot) =>
        rpc.routines
          .list({ botId: bot.id })
          .then((rows) =>
            rows.map((routine) => ({
              ...routine,
              botName: botNameById.get(bot.id) ?? bot.name,
            })),
          )
          .catch(() => [] as Array<Routine & { botName?: string }>),
      ),
    ).then((lists) => {
      if (!cancelled) setMentionRoutines(lists.flat());
    });
    void Promise.all([
      rpc.connections.list().catch(() => [] as Connection[]),
      rpc.connections.catalog({}).catch(() => [] as ConnectionCatalogItem[]),
    ]).then(([connections, catalog]) => {
      if (cancelled) return;
      const connected = connections.filter((row) => row.status === "connected");
      const options: Array<{
        id: string;
        name: string;
        authStatus: "connected" | "needs_auth";
        connectionId?: string;
      }> = connected.map((row) => ({
        id: row.id,
        name: row.displayName,
        authStatus: "connected" as const,
        connectionId: row.id,
      }));
      for (const item of catalog) {
        if (item.connected || item.noAuth) continue;
        if (
          connected.some(
            (row) =>
              row.provider.toLowerCase() === item.slug.toLowerCase() ||
              row.displayName.toLowerCase() === item.name.toLowerCase(),
          )
        ) {
          continue;
        }
        options.push({
          id: `catalog:${item.connectorId}:${item.slug}`,
          name: item.name,
          authStatus: "needs_auth",
        });
      }
      setMentionConnectors(options);
    });
    return () => {
      cancelled = true;
    };
  }, [initialBotsLoaded, mentionBotsKey, connectionsRevision]);

  useLayoutEffect(() => {
    if (initialBotsLoaded) {
      markOnce("rk:renderer:bots-committed");
      markAfterPaint("rk:renderer:bots-painted");
    }
    if (active && snapshot?.botId === active.id) {
      markOnce("rk:renderer:thread-committed");
      markAfterPaint("rk:renderer:thread-painted");
    }
    if (shellReady) {
      markOnce("rk:renderer:shell-ready");
      markAfterPaint("rk:renderer:shell-painted");
    }
  }, [active, initialBotsLoaded, shellReady, snapshot?.botId]);

  useLayoutEffect(() => {
    const pin = pinnedAroundRef.current;
    if (inGroup) {
      if (!groupId || !snapshot || snapshot.groupId !== groupId) return;
      if (initiallyScrolledThread.current === snapshot.threadId) return;
      if (expandedHistoryThread.current === snapshot.threadId) return;
      if (pin?.groupId === groupId) return;
    } else {
      if (!active || !snapshot || snapshot.botId !== active.id) return;
      if (initiallyScrolledThread.current === snapshot.threadId) return;
      if (expandedHistoryThread.current === snapshot.threadId) return;
      if (pin?.botId === active.id) return;
    }
    const element = messageScroll.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    initiallyScrolledThread.current = snapshot.threadId;
  }, [active, groupId, inGroup, snapshot?.botId, snapshot?.groupId, snapshot?.threadId]);

  const openBot = useCallback((id: string) => navigate(`/app/${id}`), [navigate]);
  const loadOlder = useCallback(() => loadOlderMessagesRef.current(), []);
  const jumpToReplyMessage = useCallback(
    (messageId: string) => {
      const visualId = pageProjection.foldedInto.get(messageId) ?? messageId;
      const existing = messageScroll.current?.querySelector(
        `[data-message-id="${CSS.escape(visualId)}"]`,
      );
      if (existing) {
        // Cancel any in-flight around-fetch so it cannot overwrite this scroll.
        jumpGeneration.current += 1;
        setScrollRequest({ messageId, nonce: jumpGeneration.current });
        return;
      }
      const groupId = activeGroupId.current;
      if (groupId) {
        void jumpToMessageRef.current({ groupId, messageId }).catch(() => undefined);
        return;
      }
      const botId = activeBotId.current;
      if (botId) void jumpToMessageRef.current({ botId, messageId }).catch(() => undefined);
    },
    [pageProjection],
  );
  const answerMessage = useCallback(
    async (message: ThreadMessage, text: string, username?: string, login?: WebsiteLoginAnswer) => {
      const botId = activeBotId.current;
      const groupId = activeGroupId.current;
      if (!botId && !groupId) return;
      const target = groupId ? { groupId } : { botId: botId! };
      const protectedAnswer = login !== undefined;
      const markAnswerReceived = () => {
        updateSnapshot((prev) =>
          prev?.threadId === message.threadId
            ? {
                ...prev,
                ...(protectedAnswer && {
                  messages: prev.messages.map((row) =>
                    row.id === message.id && row.runId === message.runId
                      ? {
                          ...row,
                          blocks: row.blocks.map((block) =>
                            block.kind === "ask" && block.loginFields
                              ? { ...block, status: "answered" as const, answer: "" }
                              : block,
                          ),
                        }
                      : row,
                  ),
                }),
                answerableApprovalMessageIds: prev.answerableApprovalMessageIds?.filter((id) =>
                  prev.messages.some((row) => row.id === id && row.runId !== message.runId),
                ),
              }
            : prev,
        );
      };
      const refreshTarget = () =>
        groupId && activeGroupId.current === groupId
          ? refreshGroupThreadRef.current(groupId)
          : botId && activeBotId.current === botId
            ? refreshThreadRef.current(botId)
            : undefined;
      try {
        await rpc.threads.answer({
          ...target,
          runId: message.runId ?? "",
          messageId: message.id,
          answer: text,
          ...(username ? { username } : {}),
          ...(login ? { login } : {}),
        });
      } catch (error) {
        if (!protectedAnswer) throw error;
        if (
          !(await reconcileWebsiteLoginAnswer(
            message,
            async () =>
              (
                await rpc.threads.messages({ ...target, around: { messageId: message.id } })
              ).messages,
            {
              rejection: error,
              confirmed: () => {
                markAnswerReceived();
                void refreshTarget()?.catch(() => undefined);
              },
            },
          ))
        )
          throw error;
        return;
      }
      markAnswerReceived();
      const refresh = refreshTarget();
      if (protectedAnswer) await refresh?.catch(() => undefined);
      else await refresh;
    },
    [],
  );
  const reactToMessage = useCallback(
    async (message: ThreadMessage, reaction: MessageReaction) => {
      const botId = activeSnapshot?.botId;
      const groupId = activeSnapshot?.groupId;
      const grant = activeSnapshot?.memberGrant;
      if (!botId && !groupId) return;
      try {
        await rpc.threads.react({
          ...(groupId ? { groupId } : { botId: botId!, memberGrant: grant }),
          messageId: message.id,
          reaction,
          clientNonce: newClientNonce(),
        });
      } catch (error) {
        const stillHere = groupId
          ? activeGroupId.current === groupId
          : activeBotId.current === botId && snapshotRef.current?.memberGrant === grant;
        if (!stillHere) return;
        setSendError(errorText(error, t`Could not update reaction`));
      }
    },
    [activeSnapshot?.botId, activeSnapshot?.groupId, activeSnapshot?.memberGrant, t],
  );
  const onAttachmentPick = useCallback(
    async (files: FileList | null) => {
      const threadKey = draftScopeKey;
      if (!threadKey || !files?.length) return;
      const existing = readComposerDraft(threadKey).attachments;
      const next: PendingAttachment[] = [];
      const skipped: string[] = [];
      let overLimit = 0;
      for (const file of Array.from(files)) {
        if (existing.length + next.length >= ATTACHMENT_MAX_COUNT) {
          overLimit += 1;
          continue;
        }
        if (file.size > ATTACHMENT_MAX_BYTES) {
          skipped.push(t`${file.name} (over 10 MiB)`);
          continue;
        }
        const mimeType = inferAttachmentMimeType(file.name, file.type);
        if (!mimeType) {
          skipped.push(file.name);
          continue;
        }
        next.push({
          id: newClientNonce(),
          threadKey,
          file,
          previewUrl: mimeType.startsWith("image/") ? URL.createObjectURL(file) : undefined,
        });
      }
      if (next.length)
        updateComposerDraft((current) => ({ attachments: [...current.attachments, ...next] }));
      const notices = [
        ...(overLimit
          ? [t`Up to ${ATTACHMENT_MAX_COUNT} attachments. ${overLimit} not added.`]
          : []),
        ...(skipped.length ? [t`Skipped ${skipped.join(", ")}`] : []),
      ];
      setAttachmentNotice(notices.length ? { scopeKey: threadKey, text: notices.join(" ") } : null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    },
    [draftScopeKey, updateComposerDraft, t],
  );
  const removeAttachment = useCallback(
    (attachment: PendingAttachment) => {
      revokePendingAttachmentPreviews([attachment]);
      updateComposerDraft((current) => ({
        attachments: current.attachments.filter((item) => item.id !== attachment.id),
      }));
      setAttachmentNotice((current) =>
        current?.scopeKey === attachment.threadKey ? null : current,
      );
    },
    [updateComposerDraft],
  );
  const refreshModelConnection = useCallback(async () => {
    const selection = currentSpaceSelectionGeneration();
    const me = await rpc.me();
    if (selection !== currentSpaceSelectionGeneration()) return;
    setBootstrapMe((current) =>
      current?.userId === me.userId && current.spaceId === me.spaceId
        ? {
            ...current,
            needsModel: me.needsModel,
            defaultModelUnavailable: me.defaultModelUnavailable,
          }
        : current,
    );
  }, []);

  const sendMessage = useCallback(
    async (
      text: string,
      mentions: ComposerMention[] = [],
      submittedVersion: number,
    ): Promise<boolean> => {
      const initialBotTarget = activeBotId.current;
      const initialGroupTarget = activeGroupId.current;
      const newChat = inNewChatRef.current ? pendingChatRef.current : null;
      const originThreadKey = draftScopeKey;
      if (
        (!initialBotTarget && !initialGroupTarget && !newChat?.botIds.length) ||
        !originThreadKey ||
        sendingRef.current
      )
        return false;
      const submitted = readComposerDraft(originThreadKey);
      if (submitted.version !== submittedVersion || (chain.active && !chain.target)) return false;
      const attachments = submitted.attachments;
      const replyIssue = subagentReplyIssue(submitted.replyTarget, {
        attachments: attachments.length,
        mentions: mentions.length,
        skill: Boolean(submitted.selectedSkill),
      });
      if (replyIssue) {
        setSendError(
          replyIssue === "subagent_text_only"
            ? t`Reply to a subtask with plain text only.`
            : t`This subtask is no longer accepting replies.`,
        );
        return false;
      }
      const plan = resolveComposerSendPlan({
        text,
        mentions,
        hasAttachments: attachments.length > 0,
      });
      if (plan.isNoOp) return false;
      const reroutedToGroup = Boolean(
        plan.rerouteGroupId && plan.rerouteGroupId !== initialGroupTarget,
      );
      let groupTarget = plan.rerouteGroupId ?? initialGroupTarget;
      const botTarget = reroutedToGroup
        ? undefined
        : newChat?.botIds.length === 1
          ? newChat.botIds[0]
          : initialBotTarget;
      const current = snapshotRef.current;
      let destination = groupTarget ? { groupId: groupTarget } : { botId: botTarget };
      const targetMessages =
        !newChat &&
        current &&
        (groupTarget ? current.groupId === groupTarget : current.botId === botTarget)
          ? current.messages
          : [];
      const pageReply: ReturnType<PageSession["send"]> =
        !reroutedToGroup && plan.shouldSend
          ? pages.session.send(plan.trimmed, targetMessages, submitted.replyTarget?.id)
          : { text: plan.trimmed };
      const replyQuote = reroutedToGroup ? undefined : submitted.replyQuote;
      const fromSkill =
        submitted.selectedSkill && plan.trimmed === USAGE_COMMAND ? (true as const) : undefined;
      const attempt = composerSendAttempts.acquire(
        originThreadKey,
        composerSendSignature({
          text: plan.trimmed,
          fromSkill,
          imageHandling: submitted.imageHandling,
          target:
            newChat && newChat.botIds.length > 1 && !reroutedToGroup
              ? { groupId: `new-chat:${newChat.id}:${newChat.botIds.join(",")}` }
              : destination,
          mentions: plan.mentionPayload,
          routineIds: plan.routineIds,
          attachments,
          replyToMessageId: reroutedToGroup ? undefined : submitted.replyTarget?.id,
          replyChainId: reroutedToGroup || submitted.replyTarget ? undefined : chain.anchor,
          replyQuote,
        }),
        {
          replyToMessageId: reroutedToGroup
            ? undefined
            : (pageReply.replyToMessageId ??
              submitted.replyTarget?.id ??
              (plan.trimmed === USAGE_COMMAND ? undefined : chain.target?.id)),
          fromPage: pageReply.replyToMessageId && !submitted.replyTarget?.id ? true : undefined,
          pageContext: pageReply.pageContext,
        },
      );
      if (!attempt) return false;
      const { replyToMessageId, fromPage: isPageReply, pageContext } = attempt.pageReply;
      const context = { context: { spaceId: bootstrapMe?.spaceId } };
      const isCurrentAttempt = () => composerSendAttempts.isCurrent(originThreadKey, attempt);
      const stillHere = () =>
        draftScopeKeyRef.current === originThreadKey &&
        activeGroupId.current === initialGroupTarget &&
        activeBotId.current === initialBotTarget;
      if (
        plan.shouldSend &&
        (plan.trimmed !== USAGE_COMMAND || fromSkill || attachments.length || replyToMessageId) &&
        (groupTarget || botsRef.current.find((bot) => bot.id === botTarget)?.notifyOnFinish)
      ) {
        const permissionRequest = requestBrowserNotificationPermission();
        if (permissionRequest) void permissionRequest.then(flushPendingBrowserNotifications);
      }
      sendingRef.current = true;
      setPendingSendScope(originThreadKey);
      setSending(true);
      setSendError(null);
      let succeeded = false;
      try {
        // The server scopes a send nonce to its reader grant. Keep both across a lost response.
        if (!newChat && !groupTarget && memberGrant) attempt.memberGrant ??= memberGrant;
        if (sharedChat && !attempt.memberGrant && !groupTarget && botTarget) {
          // The first send can beat the initial GET. Never submit a shared draft without a reader.
          const opened = await rpc.threads.get({ botId: botTarget }, context);
          if (!opened.sharedChat || !opened.memberGrant) {
            await refreshBots();
            return false;
          }
          attempt.memberGrant = opened.memberGrant;
        }
        if (newChat && plan.shouldSend && !reroutedToGroup && newChat.botIds.length > 1) {
          const creation = groupCreationIntent(newChat, botsRef.current);
          setPendingChat((current) => (current.id === newChat.id ? { ...newChat } : current));
          if (!newChat.groupId) {
            const group = await rpc.groups.create(creation, context);
            newChat.groupId = group.id;
            setPendingChat((current) => (current.id === newChat.id ? { ...newChat } : current));
            setGroups((current) =>
              current.some((item) => item.id === group.id) ? current : [group, ...current],
            );
          }
          groupTarget = newChat.groupId;
          destination = { groupId: groupTarget };
        }
        if (!isCurrentAttempt()) return false;
        const target = attempt.memberGrant
          ? { ...destination, memberGrant: attempt.memberGrant }
          : destination;
        const sendWithRoutines =
          plan.shouldRunRoutines &&
          attachments.some((item) =>
            inferAttachmentMimeType(item.file.name, item.file.type)?.startsWith("image/"),
          );
        if (plan.shouldRunRoutines && !sendWithRoutines) {
          const routineResults = await Promise.allSettled(
            plan.routineIds.map(async (routineId) => {
              if (!isCurrentAttempt()) return;
              if (attempt.completedRoutineIds.has(routineId)) return;
              await rpc.routines.testRun(
                {
                  routineId,
                  memberGrant: attempt.memberGrant,
                  clientNonce: `routine-mention:${attempt.clientNonce}:${routineId}`,
                },
                context,
              );
              attempt.completedRoutineIds.add(routineId);
            }),
          );
          for (const result of routineResults) {
            if (result.status === "rejected") throw result.reason;
          }
        }
        if (!isCurrentAttempt()) return false;
        if (plan.shouldSend) {
          const artifactIds: string[] = [];
          for (const pending of attachments) {
            if (!isCurrentAttempt()) return false;
            let artifactId = attempt.uploadedArtifactIds.get(pending.id);
            if (!artifactId) {
              const mimeType = inferAttachmentMimeType(pending.file.name, pending.file.type);
              if (!mimeType) throw new Error(t`Unsupported file type: ${pending.file.name}`);
              const contentBase64 = await readFileAsBase64(pending.file);
              if (!isCurrentAttempt()) return false;
              const artifact = await rpc.artifacts.create(
                {
                  ...target,
                  name: pending.file.name,
                  mimeType,
                  contentBase64,
                  clientNonce: `${attempt.clientNonce}:attachment:${pending.id}`,
                },
                context,
              );
              artifactId = artifact.id;
              attempt.uploadedArtifactIds.set(pending.id, artifactId);
            }
            artifactIds.push(artifactId);
          }
          if (!isCurrentAttempt()) return false;
          const input = {
            ...target,
            clientNonce: attempt.clientNonce,
            text: plan.trimmed || undefined,
            fromSkill,
            mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
            artifactIds: artifactIds.length ? artifactIds : undefined,
            imageHandling: submitted.imageHandling ?? "confirm",
            replyToMessageId,
            ...(isPageReply ? { fromPage: true as const } : {}),
            pageContext,
            replyQuote: replyQuote ?? undefined,
          };
          const sent = await (sendWithRoutines
            ? rpc.threads.sendWithRoutines(
                { ...input, artifactIds, routineIds: plan.routineIds },
                context,
              )
            : rpc.threads.send(input, context)
          ).catch((error: unknown) => {
            composerSendAttempts.rejectPageContext(originThreadKey, attempt, error);
            const rejection = error as {
              data?: { reason?: unknown; imageInputStatus?: unknown; botId?: unknown };
            } | null;
            if (
              isCurrentAttempt() &&
              stillHere() &&
              rejection?.data?.reason === "model_image_input_unsupported"
            ) {
              const { imageInputStatus, botId } = rejection.data;
              setImageSendRefusal((previous) => ({
                draftKey: originThreadKey,
                version: submitted.version,
                revision: (previous?.revision ?? 0) + 1,
                status: imageInputStatus === "unsupported" ? "unsupported" : "unknown",
                botId: typeof botId === "string" ? botId : undefined,
              }));
            }
            throw error;
          });
          if (!isCurrentAttempt()) return false;
          if (
            !sent ||
            !Number.isSafeInteger(sent.seq) ||
            sent.seq < 0 ||
            (!("modelRequired" in sent && sent.modelRequired === true) &&
              !("usageChecked" in sent && sent.usageChecked === true) &&
              !("runId" in sent && sent.runId && sent.taskId))
          ) {
            throw new Error(t`Send not confirmed. Your draft is kept.`);
          }
          if (!newChat && !reroutedToGroup && stillHere()) {
            setSentMessageScroll({ scope: originThreadKey, seq: sent.seq });
          }
          if (botTarget && stillHere() && "runId" in sent) {
            updateSnapshot((current) =>
              applyThreadSendReceipt(
                current,
                {
                  botId: botTarget,
                  runId: sent.runId,
                  taskId: sent.taskId,
                  eventSeq: sent.eventSeq,
                },
                terminalRunReceipts.current,
              ),
            );
          }
          if (botTarget && stillHere() && "modelRequired" in sent) {
            void refreshModelConnection().catch(() => undefined);
          }
          if (sent.deliveredImageHandling && sent.deliveredImageHandling !== input.imageHandling) {
            // The nonce was acknowledged, but the requested change was not sent.
            // Keep the draft and retire the acknowledged attempt.
            succeeded = true;
            writeComposerDraft(originThreadKey, {
              deliveryNotice: {
                imageHandling: sent.deliveredImageHandling,
                chatPath:
                  newChat || reroutedToGroup
                    ? groupTarget
                      ? `/app/g/${groupTarget}`
                      : botTarget
                        ? `/app/${botTarget}`
                        : undefined
                    : undefined,
              },
            });
            if (groupTarget) void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
            else if (botTarget) void refreshThreadRef.current(botTarget).catch(() => undefined);
            return false;
          }
        }
        succeeded = true;
        consumeSubmittedComposerDraft(originThreadKey, submitted);
        if (stillHere()) setAttachmentNotice(null);
        void refreshBots().catch(() => undefined);
        if (newChat && (plan.shouldSend || reroutedToGroup)) {
          const targetId = groupTarget ?? botTarget!;
          const destinationKey = makeComposerDraftKey({
            userId: userId!,
            spaceId: bootstrapMe!.spaceId,
            targetKind: groupTarget ? "group" : "bot",
            targetId,
          });
          if (moveComposerDraft(originThreadKey, destinationKey)) {
            setPendingChat((current) => (current.id === newChat.id ? newChatDraft() : current));
          }
          // A pre-existing destination draft stays intact; any newer source edits
          // remain in the pending chat instead of replacing it.
          if (stillHere()) navigate(groupTarget ? `/app/g/${groupTarget}` : `/app/${targetId}`);
        } else if (reroutedToGroup && groupTarget && stillHere()) navigate(`/app/g/${groupTarget}`);
        if (groupTarget) void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
        else if (botTarget) void refreshThreadRef.current(botTarget).catch(() => undefined);
        return true;
      } catch (error) {
        if (isCurrentAttempt() && stillHere())
          setSendError(
            (error as { data?: { reason?: unknown } } | null)?.data?.reason ===
              "subagent_unavailable"
              ? t`This subtask is no longer accepting replies.`
              : isServerUnreachable(error)
                ? t`Send not confirmed. Your draft is kept.`
                : errorText(error, t`Failed to send message`),
          );
        return false;
      } finally {
        composerSendAttempts.finish(originThreadKey, attempt, succeeded);
        setPendingSendScope(null);
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      draftScopeKey,
      chain.anchor,
      chain.target,
      chain.active,
      memberGrant,
      sharedChat,
      bootstrapMe?.spaceId,
      userId,
      flushPendingBrowserNotifications,
      refreshModelConnection,
      navigate,
      t,
      pages,
    ],
  );
  const stopRun = useCallback(async () => {
    if (sending) return;
    stopReplyAnnouncements();
    invalidateComputerBoot();
    sendingRef.current = true;
    setSending(true);
    try {
      const botTarget = activeBotId.current;
      const groupTarget = activeGroupId.current;
      if (groupTarget) {
        setSendError(null);
        try {
          await rpc.threads.stop({ groupId: groupTarget });
        } catch (error) {
          if (activeGroupId.current === groupTarget) {
            setSendError(errorText(error, t`Failed to stop`));
          }
          return;
        }
        // Clear run UI ahead of the run.cancelled event so refresh races with in-flight gets.
        if (activeGroupId.current === groupTarget) {
          updateSnapshot((prev) =>
            prev && prev.groupId === groupTarget ? clearActiveThreadRuns(prev) : prev,
          );
        }
        await refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
        return;
      }
      const threadId = activeSnapshot?.threadId;
      if (!botTarget || !threadId || activeSnapshot.botId !== botTarget) return;
      const grant = activeSnapshot.memberGrant;
      const stillCurrent = () =>
        activeBotId.current === botTarget &&
        snapshotRef.current?.threadId === threadId &&
        snapshotRef.current.memberGrant === grant;
      setSendError(null);
      try {
        await rpc.threads.stop({ botId: botTarget, threadId, memberGrant: grant });
      } catch (error) {
        if (stillCurrent()) {
          setSendError(errorText(error, t`Failed to stop`));
        }
        return;
      }
      // Clear local run/busy immediately rather than waiting for run.cancelled so a
      // superseded in-flight refresh (older cursor) cannot leave Stop enabled / Take control
      // blocked while the API is already idle.
      if (!stillCurrent()) return;
      updateSnapshot((prev) => (prev ? clearActiveThreadRuns(prev) : prev));
      const currentComputer = computerRef.current;
      if (currentComputer?.busyBotName) {
        commitComputer({ ...currentComputer, busyBotName: null });
      }
      await refreshThreadRef.current(botTarget).catch(() => undefined);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [
    stopReplyAnnouncements,
    sending,
    t,
    activeSnapshot?.threadId,
    activeSnapshot?.botId,
    activeSnapshot?.memberGrant,
  ]);
  const stopTeaching = useCallback(async () => {
    const id = activeBotId.current;
    if (!id || teachBusy) return;
    const recording = taughtSkills.find(
      (skill) => skill.status === "recording" && taughtSkillsBotId === id,
    );
    if (!recording) return;
    const current = () =>
      activeBotId.current === id && snapshotRef.current?.memberGrant === privateGrant;
    setTeachBusy(true);
    try {
      await rpc.skills.stop({ skillId: recording.id, memberGrant: privateGrant });
      if (!current()) return;
      await refreshThreadRef.current(id);
      if (current()) setComputerOpen(false);
    } catch (error) {
      if (current()) setComputerError(errorText(error));
    } finally {
      setTeachBusy(false);
    }
  }, [teachBusy, taughtSkills, taughtSkillsBotId, privateGrant]);
  // Transcript and MessageView are memoized; these must stay referentially stable or every
  // Shell state change re-renders the whole transcript.
  const refreshActiveThread = useCallback(async () => {
    const groupId = activeGroupId.current;
    if (groupId) {
      await refreshGroupThreadRef.current(groupId);
      return;
    }
    const id = activeBotId.current;
    if (!id) return;
    await refreshThreadRef.current(id);
  }, []);
  const imageMessageSent = useCallback(
    (seq: number) => {
      if (!draftScopeKey || draftScopeKeyRef.current !== draftScopeKey) return;
      setSentMessageScroll({ scope: draftScopeKey, seq });
      void refreshActiveThread().catch(() => undefined);
    },
    [draftScopeKey, refreshActiveThread],
  );
  // Teach chrome needs skills applied before this resolves — refreshThread only
  // kicks skills.list off in the background, so Stop teaching would never mount
  // if that background call failed or lagged behind local recovery.
  const refreshActiveTeaching = useCallback(async () => {
    const id = activeBotId.current;
    if (!id) return;
    await refreshThreadRef.current(id);
    const skills = await rpc.skills.list({ botId: id, memberGrant: privateGrant });
    if (privateGrant && snapshotRef.current?.memberGrant !== privateGrant) return;
    if (activeBotId.current !== id) return;
    setTaughtSkills(skills);
    setTaughtSkillsBotId(id);
  }, [privateGrant]);
  const addChatRoutine = useCallback<AddRoutine>(
    (name, prompt, offer) => {
      if (routineSavePending.current) return;
      setPrivatePanel(snapshotRef.current?.memberGrant);
      resetRoutineEditor(null, {
        ...emptyRoutineDraft(),
        name,
        prompt,
        ...(offer && { schedules: [offer.schedule], offerMessageId: offer.messageId }),
      });
      setPanel("routine");
    },
    [resetRoutineEditor, setPanel],
  );
  const speakingMessageIdRef = useRef(speakingMessageId);
  speakingMessageIdRef.current = speakingMessageId;
  const speakMessage = useCallback((message: ThreadMessage) => {
    if (speakingMessageIdRef.current === message.id) {
      speaker.stop();
      return;
    }
    const text = speechFromBlocks(message.blocks);
    const id = message.botId ?? activeBotId.current;
    if (text && id) void speaker.speak(text, { botId: id, messageId: message.id });
  }, []);

  function openChatSettings(target: { botId: string } | { groupId: string }) {
    revealChatPanel();
    const isBot = "botId" in target;
    const id = isBot ? target.botId : target.groupId;
    const destKey =
      userId && bootstrapMe?.spaceId
        ? rightPanelStorageKey(userId, bootstrapMe.spaceId, isBot ? "bot" : "group", id)
        : null;
    explicitPanelTarget.current = destKey;
    pendingPanelRestore.current = null;
    navigate(isBot ? `/app/${id}` : `/app/g/${id}`);
    setPanelState(isBot ? "settings" : "group-settings");
    setRestoredPanelKey(destKey);
  }

  function openNewChat() {
    setPanel(null);
    const params = new URLSearchParams(searchParams);
    params.delete("routine");
    params.delete("m");
    params.set("new-chat", "1");
    setSearchParams(params);
  }

  function closeNewChat() {
    const params = new URLSearchParams(searchParams);
    params.delete("new-chat");
    if (initialBotsLoaded && !hasThreadRoute(bots, groups, botId, groupId)) {
      navigate(
        { pathname: firstThreadRoute(bots, groups), search: params.toString() },
        { replace: true },
      );
      return;
    }
    setSearchParams(params);
  }

  function resetPendingChatCreation(botIds: string[]) {
    const current = pendingChatRef.current;
    const next = {
      ...current,
      botIds,
      groupId: null,
      creation: null,
      creationNonce: newClientNonce(),
    };
    // Keep the draft key and files, but discard receipts for an invalid target.
    if (userId && bootstrapMe?.spaceId) {
      composerSendAttempts.clear(
        makeComposerDraftKey({
          userId,
          spaceId: bootstrapMe.spaceId,
          targetKind: "new-chat",
          targetId: current.id,
        }),
      );
    }
    pendingChatRef.current = next;
    setPendingChat((draft) => (draft.id === current.id ? next : draft));
  }

  function releaseDeletedPendingGroup(deletedGroupId: string) {
    const current = pendingChatRef.current;
    if (current.groupId === deletedGroupId) resetPendingChatCreation(current.botIds);
  }

  function removePendingRecipient(botId: string) {
    const current = pendingChatRef.current;
    if (current.botIds.includes(botId))
      resetPendingChatCreation(current.botIds.filter((id) => id !== botId));
  }

  function setBotsSidebarCollapsedPref(collapsed: boolean) {
    setBotsSidebarCollapsed(collapsed);
    writeBotsSidebarCollapsed(userId, collapsed);
  }

  function openSettings(
    section: SettingsSection = "general",
    view: IntegrationView = "all",
    reviewServerId?: string,
  ) {
    setSettingsSpaceId(null);
    setIntegrationView(view);
    setIntegrationEntry((value) => value + 1);
    setMcpReviewId(reviewServerId);
    setSettingsSection(section);
    setSettingsOpen(true);
  }

  function publishCreatedBot(receipt: BotCreationReceipt) {
    if (!botCreationEditor?.isCurrent()) return;
    const bot = receipt.bot;
    botsRefreshEpoch.current += 1;
    botsRefreshApplied.current = botsRefreshEpoch.current;
    setBots((current) =>
      current.some((item) => item.id === bot.id) ? current : [bot, ...current],
    );
    if (receipt.submitted.template && receipt.exampleNonce) {
      creationScope.examples.remember({
        scopeKey: creationScope.scopeKey,
        botId: bot.id,
        selection: receipt.submitted.template,
        exampleNonce: receipt.exampleNonce,
      });
      refreshTemplateExample((value) => value + 1);
    }
  }
  function openCreatedBot(bot: Bot) {
    if (!botCreationEditor?.isCurrent() || bot.spaceId !== creationSpaceId) return;
    const destKey = userId ? rightPanelStorageKey(userId, bot.spaceId, "bot", bot.id) : null;
    explicitPanelTarget.current = destKey;
    pendingPanelRestore.current = null;
    navigate(`/app/${bot.id}`);
    setPanelState("on-hand");
    setRestoredPanelKey(destKey);
  }

  async function bootComputer({
    botId: targetBotId,
    takeControl,
    overlay,
    force = false,
    onlyIfRunning = false,
  }: {
    botId: string;
    takeControl: boolean;
    overlay: boolean;
    force?: boolean;
    onlyIfRunning?: boolean;
  }) {
    const cached = privateGrant ? undefined : computerCacheRef.current.get(targetBotId);
    const targetComputer = computer?.botId === targetBotId ? computer : (cached?.computer ?? null);
    if (
      computerStateRequiresRecovery(targetComputer?.state) ||
      targetComputer?.state === "stopping"
    )
      return false;
    const targetScreen = computer?.botId === targetBotId ? screenUrl : (cached?.screenUrl ?? null);
    const needsBoot = force || targetComputer?.state !== "running" || !targetScreen;
    const pending = computerBootAttempt.current;
    let provision = pending?.botId === targetBotId && pending.isCurrent() ? pending : null;
    if (provision && !onlyIfRunning) provision.intent.allowWake = true;
    let stillThisBoot = provision?.isCurrent;
    if (!stillThisBoot) {
      const epoch = ++computerBootEpoch.current;
      const owner = settingsOwner;
      const spaceId = selectedSpaceId() ?? groupSettingsActor.current.spaceId;
      const selectionGeneration = currentSpaceSelectionGeneration();
      const apiOrigin = window.location.origin;
      const activeId = activeBotId.current;
      const groupId = activeGroupId.current;
      const mode = botsRef.current.find((bot) => bot.id === targetBotId)?.computerMode;
      const isCurrent = () =>
        computerBootEpoch.current === epoch &&
        committedSettingsOwner.current === owner &&
        window.location.origin === apiOrigin &&
        currentSpaceSelectionGeneration() === selectionGeneration &&
        (selectedSpaceId() ?? groupSettingsActor.current.spaceId) === spaceId &&
        activeBotId.current === activeId &&
        activeGroupId.current === groupId &&
        computerBotIdRef.current === targetBotId &&
        botsRef.current.some(
          (bot) => bot.id === targetBotId && bot.spaceId === spaceId && bot.computerMode === mode,
        );
      stillThisBoot = isCurrent;
      if (needsBoot) {
        const client = createSpaceRpc(spaceId ?? null, isCurrent);
        // Claim the provision before dispatch so both views share only the in-flight boot.
        const intent = { allowWake: !onlyIfRunning };
        const promise = Promise.resolve().then(async () => {
          const passive = !intent.allowWake;
          const status = await client.computer.boot({
            ...(privateGrant && { memberGrant: privateGrant }),
            botId: targetBotId,
            ...(passive ? { onlyIfRunning: true } : {}),
          });
          // If the passive read found a stopped or metered computer, honor an
          // explicit Open that arrived while it was in flight.
          if (
            passive &&
            intent.allowWake &&
            isCurrent() &&
            (status.state !== "running" || status.requiresExplicitWake) &&
            status.state !== "stopping" &&
            !computerStateRequiresRecovery(status.state)
          ) {
            return client.computer.boot({
              ...(privateGrant && { memberGrant: privateGrant }),
              botId: targetBotId,
            });
          }
          return status;
        });
        const attempt = { botId: targetBotId, isCurrent, promise, intent };
        provision = attempt;
        computerBootAttempt.current = attempt;
        const clear = () => {
          if (computerBootAttempt.current === attempt) computerBootAttempt.current = null;
        };
        void promise.then(clear, clear);
      }
    }
    computerBootObservation.current = stillThisBoot;
    if (overlay && needsBoot) setBooting(true);
    setComputerError(null);
    setComputerErrorFromScreen(false);
    setFailedComputerRelease(null);
    try {
      const status = provision ? await provision.promise : null;
      if (!stillThisBoot()) return;
      if (status) {
        commitComputer(status);
        cacheComputerFor(targetBotId, { computer: status });
      }
      if (takeControl) {
        await createSpaceRpc(
          selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null,
          stillThisBoot,
        ).computer.takeover({
          ...(privateGrant && { memberGrant: privateGrant }),
          botId: targetBotId,
        });
        if (!stillThisBoot()) return;
      }
      await refreshComputerFor(targetBotId, stillThisBoot, true);
      if (
        stillThisBoot() &&
        document.visibilityState === "visible" &&
        computerVisible.current &&
        computerRef.current?.botId === targetBotId &&
        computerRef.current.state === "running"
      ) {
        // Explicit Open has completed its own scoped boot/status read.
        screenReadiness.current?.settle(false);
        screenReadiness.current = {
          botId: targetBotId,
          confirmed: true,
          wait: Promise.resolve(true),
          settle() {},
        };
        setVisibleComputerScreen({
          botId: targetBotId,
          ownerKey: settingsOwner.key,
          spaceId: selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null,
          selection: currentSpaceSelectionGeneration(),
        });
      }
    } catch (error) {
      if (!stillThisBoot() || dismissDeniedPrivateComputer(error)) return;
      setComputerError(errorText(error, t`Could not take control`));
      setComputerErrorFromScreen(false);
      throw error;
    } finally {
      if (stillThisBoot()) setBooting(false);
    }
  }

  async function refreshComputerFor(
    targetBotId: string,
    isCurrent?: () => boolean,
    explicitScreen = false,
  ) {
    if (isCurrent?.() === false) return;
    const activeTarget = activeBotId.current === targetBotId;
    // Member snapshots can advance past a control event without carrying computer state.
    if (privateGrant || !activeTarget) {
      if (computerBotIdRef.current !== targetBotId) return;
      const client = isCurrent
        ? createSpaceRpc(selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null, isCurrent)
        : rpc;
      // An earlier heartbeat may still report the holder from before takeover or release.
      const controlRead = privateGrant ? ++memberControlRead.current : undefined;
      const before = computerRef.current;
      const status = await client.computer.status({
        ...(privateGrant && { memberGrant: privateGrant }),
        botId: targetBotId,
      });
      if (
        isCurrent?.() === false ||
        computerBotIdRef.current !== targetBotId ||
        (privateGrant && snapshotRef.current?.memberGrant !== privateGrant)
      )
        return;
      if (
        !privateGrant ||
        (controlRead === memberControlRead.current && computerRef.current === before)
      ) {
        commitComputer(status);
        cacheComputerFor(targetBotId, { computer: status });
      }
    }
    if (activeTarget) {
      await refreshThread(targetBotId, undefined, isCurrent, explicitScreen);
      return;
    }
    await refreshComputerScreen(targetBotId, isCurrent, explicitScreen);
  }

  useEffect(() => {
    if (panel !== "computer") {
      autoBooted.current = null;
      return;
    }
    if (!active) return;
    const botId = active.id;
    const visibilityEpoch = computerVisibilityEpoch.current;
    let cancelled = false;
    void (async () => {
      // Refresh from the server first. A stale SSE "booting" snapshot used to
      // skip this effect, so an RPC takeover never showed "You have control".
      await refreshThread(botId).catch(() => null);
      if (
        cancelled ||
        activeBotId.current !== botId ||
        document.visibilityState !== "visible" ||
        visibilityEpoch !== computerVisibilityEpoch.current
      )
        return;
      // A newer committed snapshot can reject the refresh response as stale.
      const snap = snapshotRef.current;
      if (snap?.botId !== botId) return;
      // Status events update the computer independently of the thread snapshot.
      const observed = computerRef.current;
      const state = (observed?.botId === botId ? observed : snap.computer)?.state;
      const screen = state === "running" ? await refreshComputerScreen(botId) : null;
      if (
        cancelled ||
        activeBotId.current !== botId ||
        document.visibilityState !== "visible" ||
        visibilityEpoch !== computerVisibilityEpoch.current
      )
        return;
      const current = snapshotRef.current;
      const latest = computerRef.current;
      const currentComputer = latest?.botId === botId ? latest : current?.computer;
      const currentScreen = computerCacheRef.current.get(botId)?.screenUrl ?? screen;
      if (
        current?.botId !== botId ||
        currentComputer?.requiresExplicitWake ||
        !computerPanelNeedsScreen(currentComputer?.state, currentScreen) ||
        screenReadiness.current?.confirmed !== true ||
        autoBooted.current === botId
      )
        return;
      autoBooted.current = botId;
      await bootComputer({
        botId,
        takeControl: false,
        overlay: false,
        force: true,
        onlyIfRunning: true,
      }).catch(() => undefined);
    })();
    return () => {
      cancelled = true;
    };
  }, [panel, active?.id]);

  useEffect(() => {
    setComputerOpen(false);
    setComputerError(null);
    setComputerErrorFromScreen(false);
    setFailedComputerRelease(null);
    setComputerBotId(active?.id);
  }, [active?.id]);

  useEffect(() => {
    if (!computer?.busyBotName) {
      setComputerError(null);
      setComputerErrorFromScreen(false);
      setFailedComputerRelease(null);
    }
  }, [computer?.busyBotName]);

  useEffect(() => {
    if (panel !== "routine") {
      routineSaveRequest.current += 1;
      setRoutineError(null);
    }
  }, [panel]);

  useEffect(() => {
    if (!panelStorageKey) return;
    if (isMemberChat) {
      observedPanelKey.current = panelStorageKey;
      pendingPanelRestore.current = null;
      pendingExplicitPanel.current = false;
      explicitPanelTarget.current = null;
      if (requestedPanel !== panel) setPanelState(null);
      return;
    }
    if (observedPanelKey.current !== panelStorageKey) {
      observedPanelKey.current = panelStorageKey;
      if (pendingExplicitPanel.current || explicitPanelTarget.current === panelStorageKey) {
        pendingExplicitPanel.current = false;
        explicitPanelTarget.current = null;
        pendingPanelRestore.current = null;
        setRestoredPanelKey(panelStorageKey);
        return;
      }
      explicitPanelTarget.current = null;
      // Reload starts with panel=null so storage restores. In-session chat switches used to
      // keep computer/settings open; only routine was cleared (handled above). Carry is
      // session-only — do not write the carried panel onto the destination's saved prefs.
      if (
        panel === "computer" ||
        panel === "settings" ||
        panel === "group-settings" ||
        panel === "pages"
      ) {
        const carried =
          panel === "pages"
            ? "pages"
            : panel === "computer"
              ? "computer"
              : inGroup
                ? "group-settings"
                : "settings";
        pendingPanelRestore.current = null;
        if (carried !== panel) setPanelState(carried);
        setRestoredPanelKey(null);
        return;
      }
      pendingPanelRestore.current = readRightPanelState(panelStorageKey);
    }
    const saved = pendingPanelRestore.current;
    if (!saved) return;
    // Explicit routine links take precedence over a local layout preference.
    if (searchParams.has("routine")) {
      pendingPanelRestore.current = null;
      return;
    }
    if (saved.panel === "routine" && saved.routineId && routinesBotId !== active?.id) return;
    let next = saved.panel;
    if (next === "routine") {
      const routine = saved.routineId
        ? routines.find((item) => item.id === saved.routineId)
        : undefined;
      if (saved.routineId && !routine) next = "computer";
      resetRoutineEditor(routine ?? null);
    }
    pendingPanelRestore.current = null;
    setRestoredOnHand(next === "on-hand");
    setPanelState(next);
    setRestoredPanelKey(panelStorageKey);
  }, [
    panelStorageKey,
    active?.id,
    inGroup,
    isMemberChat,
    requestedPanel,
    panel,
    resetRoutineEditor,
    routinesBotId,
    routines,
    searchParams,
  ]);

  useEffect(() => {
    // Do not gate writes on ?routine= staying in the URL — a stuck/failed routine
    // list would freeze layout prefs. Deep-link handling uses setPanelState for the
    // bot-switch close so restoredPanelKey stays unset until an intentional setPanel.
    if (!panelStorageKey || restoredPanelKey !== panelStorageKey || pendingPanelRestore.current)
      return;
    writeRightPanelState(panelStorageKey, panel, editingRoutine?.id);
  }, [panelStorageKey, restoredPanelKey, panel, editingRoutine?.id]);

  useEffect(() => {
    setPeerConversation(null);
    setAttachmentNotice(null);
    setSendError(null);
  }, [draftScopeKey]);

  useEffect(() => {
    const heartbeatBotId = computerBot?.id ?? active?.id;
    if (!watchingComputer || !heartbeatBotId || !userId) return;
    const actor = groupSettingsActor.current;
    const owner = settingsOwner;
    const spaceId = selectedSpaceId() ?? actor.spaceId ?? null;
    const selection = currentSpaceSelectionGeneration();
    let disposed = false;
    let visibilityEpoch = 0;
    let refreshScreen = true;
    let recheckQueued = false;
    function prepareScreenRead() {
      screenReadiness.current?.settle(false);
      let resolve!: (running: boolean) => void;
      const observation = {
        botId: heartbeatBotId!,
        confirmed: null as boolean | null,
        wait: new Promise<boolean>((done) => {
          resolve = done;
        }),
        settle(running: boolean) {
          if (observation.confirmed !== null) return;
          observation.confirmed = running;
          resolve(running);
        },
      };
      screenReadiness.current = observation;
      return observation;
    }
    const presented = () =>
      !disposed &&
      document.visibilityState === "visible" &&
      computerVisible.current &&
      computerBotIdRef.current === heartbeatBotId &&
      spaceId === actor.spaceId &&
      owner === committedSettingsOwner.current &&
      actor.userId === groupSettingsActor.current.userId &&
      actor.spaceId === groupSettingsActor.current.spaceId &&
      spaceId === (selectedSpaceId() ?? groupSettingsActor.current.spaceId ?? null) &&
      selection === currentSpaceSelectionGeneration();
    const heartbeat = createComputerHeartbeat({
      intervalMs: () => (computerRef.current?.state === "stopping" ? 2000 : 60_000),
      ping: async (signal) => {
        const requestEpoch = visibilityEpoch;
        const controlRead = memberControlRead.current;
        const current = () => !signal.aborted && requestEpoch === visibilityEpoch && presented();
        if (!current()) return;
        const observation =
          screenReadiness.current?.confirmed === false
            ? prepareScreenRead()
            : screenReadiness.current;
        const before = computerRef.current;
        const client = createSpaceRpc(spaceId, current);
        let status: ComputerStatus;
        try {
          status = currentComputerStatus(
            await client.computer.status(
              { ...(privateGrant && { memberGrant: privateGrant }), botId: heartbeatBotId },
              { signal },
            ),
          );
        } catch (error) {
          observation?.settle(false);
          if (current()) {
            recheckQueued = false;
            dismissDeniedPrivateComputer(error);
          }
          throw error;
        }
        if (
          !current() ||
          status.botId !== heartbeatBotId ||
          controlRead !== memberControlRead.current
        ) {
          observation?.settle(false);
          return;
        }
        recheckQueued = false;
        // Status has no event cursor. Never overwrite an event received while the read waited.
        if (computerRef.current === before) {
          commitComputer(status, "attendance-read");
          cacheComputerFor(heartbeatBotId, { computer: status });
        }
        const latest = computerRef.current;
        if (
          status.state !== "running" ||
          latest?.botId !== heartbeatBotId ||
          latest.state !== "running"
        ) {
          observation?.settle(false);
          if (status.state !== "running" && latest?.state === "running" && latest !== before)
            recheckComputerStatus.current?.(heartbeatBotId);
          return;
        }
        observation?.settle(true);
        setVisibleComputerScreen({
          botId: heartbeatBotId,
          ownerKey: owner.key,
          spaceId,
          selection,
        });
        if (refreshScreen) {
          refreshScreen = false;
          void refreshComputerScreen(heartbeatBotId, current).catch(() => undefined);
        }
        await client.computer
          .heartbeat(
            { ...(privateGrant && { memberGrant: privateGrant }), botId: heartbeatBotId },
            { signal },
          )
          .catch((error) => {
            if (current()) dismissDeniedPrivateComputer(error);
            throw error;
          });
      },
    });
    const restartObservation = () => {
      visibilityEpoch += 1;
      computerVisibilityEpoch.current += 1;
      setVisibleComputerScreen(null);
      screenRequest.current += 1;
      screenReadAbort.current?.abort();
      heartbeat.setEnabled(false);
      refreshScreen = true;
      prepareScreenRead();
      heartbeat.setEnabled(presented());
    };
    const recheckRunningComputer = (botId: string) => {
      if (botId !== heartbeatBotId || !presented() || recheckQueued) return;
      recheckQueued = true;
      // An event invalidates the older observation; only a fresh status read can reconnect.
      restartObservation();
    };
    recheckComputerStatus.current = recheckRunningComputer;
    const attendVisibleComputer = () => {
      recheckQueued = false;
      restartObservation();
    };
    prepareScreenRead();
    heartbeat.setEnabled(presented());
    document.addEventListener("visibilitychange", attendVisibleComputer);
    window.addEventListener("online", attendVisibleComputer);
    return () => {
      disposed = true;
      if (recheckComputerStatus.current === recheckRunningComputer)
        recheckComputerStatus.current = null;
      visibilityEpoch += 1;
      computerVisibilityEpoch.current += 1;
      setVisibleComputerScreen(null);
      screenReadiness.current?.settle(false);
      screenReadiness.current = null;
      heartbeat.dispose();
      screenRequest.current += 1;
      screenReadAbort.current?.abort();
      document.removeEventListener("visibilitychange", attendVisibleComputer);
      window.removeEventListener("online", attendVisibleComputer);
    };
  }, [
    watchingComputer,
    privateGrant,
    computerBot?.id,
    active?.id,
    userId,
    settingsOwner,
    settingsCurrentSpaceId,
    computerSelection,
  ]);

  /** Opening only watches; an explicit Take control requests the control lease. */
  async function openComputer(botId?: string, takeControl = false) {
    const id = botId ?? active?.id;
    if (!id) return false;
    const bot = botsRef.current.find((candidate) => candidate.id === id);
    if (!bot) return false;
    if (privateGrant) {
      if (id !== active?.id) return false;
      setPrivatePanel(privateGrant);
    }
    if (computerBotIdRef.current !== id) {
      invalidateComputerBoot();
      setComputerError(null);
      setComputerErrorFromScreen(false);
      setFailedComputerRelease(null);
    }
    computerBotIdRef.current = id;
    setComputerBotId(id);
    const cached = privateGrant ? undefined : computerCacheRef.current.get(id);
    const targetComputer = computer?.botId === id ? computer : (cached?.computer ?? null);
    const targetScreen = computer?.botId === id ? screenUrl : (cached?.screenUrl ?? null);
    if (computer?.botId !== id) {
      commitComputer(targetComputer);
      setScreenUrl(targetScreen);
    }
    setComputerOpen(true);
    computerVisible.current = true;
    if (
      computerStateRequiresRecovery(targetComputer?.state) ||
      targetComputer?.state === "stopping"
    )
      return false;
    const needsTakeover = takeControl && !userHoldsComputerControl(targetComputer, id);
    const blocked = computerTakeoverBlocked(targetComputer, snapshot?.run?.status);
    try {
      await bootComputer({
        botId: id,
        takeControl: needsTakeover && !blocked,
        overlay: (needsTakeover && !blocked) || targetComputer?.state !== "running",
        force: targetComputer?.state !== "running",
      });
      return true;
    } catch {
      // computerError already set in bootComputer
      return false;
    }
  }
  async function takeComputerControl(botId: string) {
    if (computerControlPending.current) return false;
    computerControlPending.current = true;
    computerControlEpoch.current += 1;
    setTakingComputerControl(true);
    try {
      return await openComputer(botId, true);
    } finally {
      computerControlPending.current = false;
      setTakingComputerControl(false);
    }
  }
  openComputerRef.current = openComputer;
  const onOpenComputer = useCallback((botId?: string) => {
    void openComputerRef.current(botId);
  }, []);

  const releaseComputer = useCallback(
    async (reason?: ComputerReleaseReason, expectedBotId?: string, releaseCompleted = false) => {
      const botId = computerBotIdRef.current ?? activeBotId.current;
      if (!botId || (expectedBotId && expectedBotId !== botId)) return;
      const epoch = ++computerControlEpoch.current;
      const current = () =>
        computerControlEpoch.current === epoch &&
        (computerBotIdRef.current ?? activeBotId.current) === botId;
      setComputerError(null);
      setComputerErrorFromScreen(false);
      setFailedComputerRelease(null);
      let released = releaseCompleted;
      try {
        if (!released) {
          await rpc.computer.release({
            ...(privateGrant && { memberGrant: privateGrant }),
            botId,
            reason,
          });
          released = true;
        }
        if (!current()) return;
        await refreshComputerFor(botId, current);
        if (!current()) return;
        await refreshComputerScreen(botId, current);
        if (!current()) return;
        const groupId = activeGroupId.current;
        if (groupId) {
          await refreshGroupThreadRef.current(groupId).catch(() => undefined);
        }
      } catch (error) {
        if (!current() || dismissDeniedPrivateComputer(error)) return;
        setComputerError(t`Could not continue`);
        setComputerErrorFromScreen(false);
        setFailedComputerRelease({ botId, reason, ...(released ? { released: true } : {}) });
      }
    },
    [t, privateGrant],
  );

  function dismissComposerError() {
    if (cleanupError) {
      if (memoryCleanupScope) {
        dismissedMemoryCleanupNotices.current.add(
          JSON.stringify([memoryCleanupScope, cleanupNotice?.provisional === true]),
        );
        setMemoryCleanupNotices((current) => {
          const next = { ...current };
          delete next[memoryCleanupScope];
          return next;
        });
      }
      return;
    }
    // The strip shows one message at a time, so only dismiss the run failure when it is the
    // one on screen; otherwise a live run would be silenced before it has even failed.
    const failedRunId = displayedRunErrorId;
    setSendError(null);
    if (failedRunId) {
      rememberSeenRunErrorId(failedRunId);
      setDismissedRunErrorIds((current) => new Set(current).add(failedRunId));
    }
  }

  const screenPresented =
    document.visibilityState === "visible" &&
    visibleComputerScreen?.botId === computerBot?.id &&
    visibleComputerScreen?.ownerKey === settingsOwnerKey &&
    visibleComputerScreen?.spaceId === (selectedSpaceId() ?? bootstrapMe?.spaceId ?? null) &&
    visibleComputerScreen?.selection === currentSpaceSelectionGeneration();
  const embeddedScreenUrl = embeddableScreenUrl(screenUrl);
  const hasControl = userHoldsComputerControl(computer, computerBot?.id);
  const desktopMode =
    computerOpen && hasControl && !recordingSkill && computer?.state === "running";
  const fullDesktop = desktopMode && immersive;
  useEffect(() => {
    if (!desktopMode) setImmersive(false);
    if (!computerOpen) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (besideComputer && chatColumn.current && event.composedPath().includes(chatColumn.current))
        return;
      if (fullDesktop) setImmersive(false);
      else setComputerOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [computerOpen, fullDesktop, desktopMode, besideComputer]);
  const hideScreenLoadError = computerErrorFromScreen && Boolean(embeddedScreenUrl);
  const computerScreenError =
    privateGrant && computer?.privateUnavailable ? (
      computer.privateUnavailable === "limit" ? (
        t`Computer limit reached.`
      ) : (
        t`Private computer unavailable.`
      )
    ) : computerError && !hideScreenLoadError ? (
      <div role="alert" className="flex flex-col items-center gap-3 px-6 text-center text-sm">
        <p className="text-destructive">{computerError}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            if (failedComputerRelease)
              void releaseComputer(
                failedComputerRelease.reason,
                failedComputerRelease.botId,
                failedComputerRelease.released,
              );
            else if (computerBot) void refreshComputerScreen(computerBot.id);
          }}
        >
          {failedComputerRelease ? <Trans>Retry</Trans> : <Trans>Retry screen</Trans>}
        </Button>
      </div>
    ) : null;
  const capPaused = computer?.state === "suspended" && computer.suspensionReason === "active_limit";
  const saveFailure = computer?.state === "running" && computer.workspaceSaveFailure;
  const savingWorkspace =
    computer?.state === "stopping" && computer.workspaceSaveProgress !== undefined;
  const computerPreviewScreen =
    !computerOpen &&
    computer?.kind !== "desktop" &&
    computer?.state === "running" &&
    Boolean(embeddedScreenUrl) &&
    !computerScreenError;
  const showingRecoveryHint =
    !computerOpen &&
    computer?.kind !== "desktop" &&
    !computerPreviewScreen &&
    !computerScreenError &&
    showComputerRecoveryHint;

  const userName = session.data?.user.name ?? t`You`;

  const compactSidebar = isDesktop && layout.sidebarCollapsed;
  const desktop = desktopBridge();
  const reserveWindowButtons = windowChromeKind(desktop) === "darwin";
  const currentSpace = spaces.find((space) => space.id === bootstrapMe?.spaceId);
  const currentSpaceName = currentSpace?.name ?? t`My space`;
  const groupMembers = activeSnapshot?.members ?? activeGroup?.members ?? [];
  const expandSidebar = useCallback(() => {
    if (
      compactSidebar &&
      panelVisible &&
      calculateDesktopWorkspaceLayout({
        viewportWidth: window.innerWidth,
        sidebarCollapsed: false,
        panelOpen: true,
      }).sidebarCollapsed
    )
      setPanel(null);
    setBotsSidebarCollapsedPref(false);
  }, [compactSidebar, panelVisible, setPanel, userId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!isCommandPaletteHotkey(event)) return;
      event.preventDefault();
      if (!isDesktop) {
        setCommandPaletteOpen((open) => !open);
        return;
      }
      if (compactSidebar) {
        expandSidebar();
        requestAnimationFrame(() => sidebarSearchRef.current?.focus());
      } else {
        sidebarSearchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [compactSidebar, expandSidebar, isDesktop]);

  const shell = (
    <div
      data-testid="shell-root"
      data-ready={shellReady}
      className="relative flex h-full min-w-0 overflow-hidden bg-background text-foreground/90"
      onTouchStartCapture={(event) => {
        if (
          mobileSidebarOpen ||
          event.touches.length !== 1 ||
          window.matchMedia("(min-width: 768px)").matches
        ) {
          mobileSidebarSwipeRef.current = null;
          return;
        }
        const touch = event.touches[0];
        if (!touch) return;
        const rtl = document.documentElement.getAttribute("dir") === "rtl";
        const startsAtEdge = rtl
          ? touch.clientX >= window.innerWidth - MOBILE_SIDEBAR_SWIPE_EDGE_PX
          : touch.clientX <= MOBILE_SIDEBAR_SWIPE_EDGE_PX;
        mobileSidebarSwipeRef.current = startsAtEdge
          ? { startX: touch.clientX, startY: touch.clientY }
          : null;
      }}
      onTouchEndCapture={(event) => {
        const swipe = mobileSidebarSwipeRef.current;
        mobileSidebarSwipeRef.current = null;
        const touch = event.changedTouches[0];
        if (
          !swipe ||
          !touch ||
          mobileSidebarOpen ||
          window.matchMedia("(min-width: 768px)").matches
        ) {
          return;
        }
        const rtl = document.documentElement.getAttribute("dir") === "rtl";
        const horizontal = rtl ? swipe.startX - touch.clientX : touch.clientX - swipe.startX;
        const vertical = Math.abs(touch.clientY - swipe.startY);
        if (horizontal >= MOBILE_SIDEBAR_SWIPE_DISTANCE_PX && horizontal > vertical * 1.25) {
          setMobileSidebarOpen(true);
        }
      }}
      onTouchCancelCapture={() => {
        mobileSidebarSwipeRef.current = null;
      }}
    >
      <ComputerUpdateProgress
        onCompleted={() => {
          if (active) void refreshThread(active.id);
        }}
      />
      {bootstrapMe !== undefined ? (
        <HostComputerPrompt initialMe={bootstrapMe ?? undefined} onMeUpdated={setBootstrapMe} />
      ) : null}
      {mobileSidebarOpen ? (
        <button
          type="button"
          aria-label={t`Close navigation`}
          onClick={() => setMobileSidebarOpen(false)}
          className="absolute inset-y-0 end-0 start-[min(calc(100%-48px),316px)] z-30 bg-overlay md:hidden"
        />
      ) : null}
      <aside
        data-testid="bots-sidebar"
        inert={computerOpen}
        data-collapsed={compactSidebar ? "true" : "false"}
        data-sidebar-compact={compactSidebar ? "true" : "false"}
        style={{ "--sidebar-width": `${layout.sidebarWidth}px` } as CSSProperties}
        className={`absolute inset-y-0 start-0 z-40 flex w-[calc(100%-48px)] max-w-[316px] shrink-0 flex-col border-e border-border bg-sidebar transition-[transform,width] md:static md:z-auto md:w-(--sidebar-width) md:translate-x-0 md:max-w-none ${
          mobileSidebarOpen ? "translate-x-0" : "-translate-x-full rtl:translate-x-full"
        }`}
      >
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
          data-testid="sidebar-announcement"
        >
          {sidebarAnnouncements.text}
        </div>
        <div
          className={cn(
            "app-drag workspace-header relative flex items-center",
            compactSidebar
              ? desktop
                ? "justify-end px-1 pt-5"
                : "justify-center px-2"
              : "justify-between ps-[18px] pe-3",
          )}
        >
          {desktop ? (
            <div className={compactSidebar ? "absolute start-1 top-4" : undefined}>
              <WindowChrome />
            </div>
          ) : !compactSidebar ? (
            <CogineBotWordmark className="h-auto max-h-6 w-24 text-foreground" />
          ) : null}
          <button
            type="button"
            className="app-no-drag hidden size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground md:inline-flex"
            aria-label={compactSidebar ? t`Show bots` : t`Minimize bots`}
            title={compactSidebar ? t`Show bots` : t`Minimize bots`}
            data-testid={compactSidebar ? "restore-bots-sidebar" : "minimize-bots-sidebar"}
            onClick={() => {
              if (compactSidebar) expandSidebar();
              else setBotsSidebarCollapsedPref(true);
            }}
          >
            {compactSidebar ? (
              <PanelLeftOpen size={16} strokeWidth={1.7} />
            ) : (
              <PanelLeftClose size={16} strokeWidth={1.7} />
            )}
          </button>
        </div>
        <div className={compactSidebar ? "px-5" : "px-2.5"}>
          <Popover open={spacePickerOpen} onOpenChange={setSpacePickerOpen}>
            <PopoverTrigger
              data-testid="space-menu-trigger"
              aria-label={t`Switch space`}
              title={currentSpaceName}
              className={`flex h-9 w-full items-center rounded-lg text-[13px] text-foreground hover:bg-sidebar-hover ${compactSidebar ? "justify-center" : "gap-2 px-2"}`}
              onContextMenu={(event) => {
                if (spaces.length !== 1 || !currentSpace) return;
                event.preventDefault();
                setSpacePickerOpen(false);
                spaceMenuAnchor.current = event.currentTarget;
                setSpaceMenu({
                  id: currentSpace.id,
                  position: { x: event.clientX, y: event.clientY },
                });
              }}
              onKeyDown={(event) => {
                if (
                  spaces.length !== 1 ||
                  !currentSpace ||
                  !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
                )
                  return;
                event.preventDefault();
                setSpacePickerOpen(false);
                const rect = event.currentTarget.getBoundingClientRect();
                spaceMenuAnchor.current = event.currentTarget;
                setSpaceMenu({
                  id: currentSpace.id,
                  position: { x: rect.left, y: rect.bottom },
                });
              }}
            >
              <Layers size={17} strokeWidth={1.6} className="shrink-0 text-muted-foreground" />
              {!compactSidebar ? (
                <>
                  <span
                    data-testid="sidebar-current-space"
                    className="min-w-0 flex-1 truncate text-start"
                  >
                    {currentSpaceName}
                  </span>
                  <ChevronsUpDown
                    size={14}
                    aria-hidden="true"
                    className="shrink-0 text-muted-foreground"
                  />
                </>
              ) : null}
            </PopoverTrigger>
            {spacePickerOpen ? (
              <PopoverContent
                side="bottom"
                align="start"
                className="w-[260px] max-w-[calc(100vw-2rem)] gap-0 rounded-[14px] p-1.5 text-sm shadow-pop data-closed:animate-none"
              >
                {spaces.map((space) => (
                  <Button
                    key={space.id}
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 rounded-lg text-sm font-normal"
                    onClick={() => {
                      setSpacePickerOpen(false);
                      const firstBot = space.bots[0];
                      const firstGroup = space.groups[0];
                      openSpaceChat(
                        space.id,
                        firstBot
                          ? `/app/${firstBot.id}`
                          : firstGroup
                            ? `/app/g/${firstGroup.id}`
                            : "/onboarding",
                      );
                    }}
                  >
                    <Layers size={15} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate text-start">{space.name}</span>
                    {space.id === bootstrapMe?.spaceId ? (
                      <Check size={14} className="shrink-0 text-muted-foreground" />
                    ) : null}
                  </Button>
                ))}
                <div className="my-1 border-t border-border" />
                <Button
                  data-testid="create-new-space"
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 rounded-lg text-sm font-normal"
                  onClick={() => {
                    setSpacePickerOpen(false);
                    setNewSpaceOpen(true);
                  }}
                >
                  <Plus size={15} className="text-muted-foreground" />
                  <Trans>Create space</Trans>
                </Button>
                {currentSpace ? (
                  <Button
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 rounded-lg text-sm font-normal"
                    onClick={() => {
                      setSpacePickerOpen(false);
                      openSettings("models");
                    }}
                  >
                    <Settings size={15} className="text-muted-foreground" />
                    <Trans>Space settings</Trans>
                  </Button>
                ) : null}
                {currentSpace?.canRename ? (
                  <Button
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 rounded-lg text-sm font-normal"
                    onClick={() => {
                      setSpacePickerOpen(false);
                      setRenameSpaceTarget(currentSpace);
                    }}
                  >
                    <Pencil size={15} className="text-muted-foreground" />
                    <Trans>Rename</Trans>
                  </Button>
                ) : null}
                {currentSpace?.canDelete ? (
                  <Button
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 rounded-lg text-sm font-normal text-destructive hover:text-destructive"
                    onClick={() => {
                      setSpacePickerOpen(false);
                      setDeleteSpaceTarget(currentSpace);
                    }}
                  >
                    <Trash2 size={15} />
                    <Trans>Delete</Trans>
                  </Button>
                ) : null}
              </PopoverContent>
            ) : null}
          </Popover>
        </div>
        <fieldset
          className={`relative flex min-w-0 shrink-0 gap-1.5 border-0 px-2.5 pt-2 pb-2.5 ${compactSidebar ? "flex-col items-center" : "items-center"}`}
          onBlur={(event) => {
            if (isDesktop && !event.currentTarget.contains(event.relatedTarget))
              setSidebarSearchFocused(false);
          }}
        >
          {compactSidebar ? (
            <button
              type="button"
              aria-label={t`Search`}
              data-testid="sidebar-search"
              title={t`Search`}
              onClick={() => {
                expandSidebar();
                requestAnimationFrame(() => sidebarSearchRef.current?.focus());
              }}
              className="grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent"
            >
              <Search size={17} strokeWidth={1.6} />
            </button>
          ) : (
            <InputGroup
              data-testid="sidebar-search"
              className="h-9 min-w-0 flex-1 rounded-md border-border bg-card text-fg2 focus-within:border-ring dark:bg-card"
            >
              <InputGroupAddon>
                <Search size={14} strokeWidth={1.7} />
              </InputGroupAddon>
              <InputGroupInput
                ref={sidebarSearchRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onFocus={() => setSidebarSearchFocused(true)}
                onKeyDown={(event) => {
                  if (!showSpaceSearch) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setQuery("");
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    document.querySelector<HTMLButtonElement>("[data-space-search-hit]")?.focus();
                  }
                }}
                placeholder={t`Search`}
                autoComplete="off"
                name="sidebar-search"
                className="text-[13px]"
              />
              <InputGroupAddon align="inline-end">
                <span className="text-xs text-muted-foreground group-focus-within/input-group:invisible">
                  {navigator.platform.includes("Mac") ? "⌘ K" : "Ctrl K"}
                </span>
              </InputGroupAddon>
            </InputGroup>
          )}
          {showSpaceSearch && isDesktop && !compactSidebar ? (
            <SpaceSearchResults
              floating
              query={spaceQuery}
              hits={searchHits}
              loading={searchLoading}
              onEscape={() => {
                setQuery("");
                sidebarSearchRef.current?.focus();
              }}
              onSelect={(hit) => void jumpToSearchHit(hit)}
            />
          ) : null}
          <Popover open={createMenuOpen} onOpenChange={setCreateMenuOpen}>
            <PopoverTrigger
              className="grid size-9 shrink-0 place-items-center rounded-md border border-border bg-card text-fg2 hover:bg-accent hover:text-foreground"
              title={t`Create`}
              aria-label={t`Create`}
              data-testid="create-menu-trigger"
              disabled={!bootstrapMe}
            >
              <Plus size={19} strokeWidth={1.6} />
            </PopoverTrigger>
            {createMenuOpen ? (
              <PopoverContent
                data-testid="create-menu"
                align="end"
                className="w-48 gap-0 rounded-xl p-1.5 text-[12px] data-closed:animate-none"
              >
                <Button
                  variant="ghost"
                  data-testid="create-new-bot"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    setPanel("create");
                  }}
                >
                  <Plus size={16} className="text-muted-foreground" />
                  <Trans>Create Bot</Trans>
                </Button>
                <Button
                  variant="ghost"
                  data-testid="create-new-group"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setMobileSidebarOpen(false);
                    openNewChat();
                  }}
                >
                  <LayoutGrid size={16} className="text-muted-foreground" />
                  <Trans>Create group chat</Trans>
                </Button>
              </PopoverContent>
            ) : null}
          </Popover>
        </fieldset>
        {botOrderStatus ? (
          <div
            role="status"
            data-testid="roster-order-status"
            className="px-3 pb-2 text-[11px] text-muted-foreground"
          >
            {botOrderStatus === "saving" ? t`Saving…` : t`Order not confirmed`}
          </div>
        ) : null}
        <div
          className={`rk-scroll flex flex-1 flex-col gap-0.5 overflow-y-auto pb-2.5 ${compactSidebar ? "px-3" : "px-2.5"}`}
        >
          {showSpaceSearch && !isDesktop ? (
            <SpaceSearchResults
              query={spaceQuery}
              hits={searchHits}
              loading={searchLoading}
              onEscape={() => {
                setQuery("");
                sidebarSearchRef.current?.focus();
              }}
              onSelect={(hit) => void jumpToSearchHit(hit)}
            />
          ) : (
            <>
              {activityMode && !compactSidebar ? (
                <ActivityList
                  onOpenRun={(run) => {
                    setMobileSidebarOpen(false);
                    if (run.groupId) navigate(`/app/g/${run.groupId}`);
                    else navigate(`/app/${run.botId}`);
                  }}
                />
              ) : null}
              {sidebarGroups.map((group, groupIndex) => {
                const pinnedSection = group.kind === "pinned";
                const firstInSpace =
                  groupIndex === 0 || sidebarGroups[groupIndex - 1]?.spaceId !== group.spaceId;
                const displayTitle =
                  group.kind === "unassigned" && group.baseTitle
                    ? t`Unassigned`
                    : pinnedSection
                      ? t`Pinned`
                      : group.baseTitle;
                const collapsible = !pinnedSection && Boolean(group.baseTitle);
                const collapsed =
                  !compactSidebar && collapsible && collapsedSidebarSections.has(group.collapseKey);
                const previousGroup = sidebarGroups[groupIndex - 1];
                const followsPinned =
                  previousGroup?.spaceId === group.spaceId &&
                  (previousGroup.key === "pinned" || previousGroup.key.endsWith(":pinned"));
                const groupBotIds = group.bots.flatMap((item) =>
                  item.kind === "bot" && item.chat.chatAccess?.kind !== "member"
                    ? [item.chat.id]
                    : [],
                );
                const nestedRows = nestRosterByParent(
                  group.bots,
                  compactSidebar ? new Set<string>() : collapsedRosterParents,
                );
                const treeActive = nestedRows.some((row) => row.depth > 0 || row.hasChildren);
                const rosterParent = new Map(
                  nestedRows.map((row) => [row.item.chat.id, row.parentId] as const),
                );
                // Reorder among visible siblings so keyboard and drag moves match the tree.
                const siblingBotIds = (parentId: string | null) =>
                  nestedRows.flatMap((row) =>
                    row.item.kind === "bot" &&
                    row.item.chat.chatAccess?.kind !== "member" &&
                    row.parentId === parentId
                      ? [row.item.chat.id]
                      : [],
                  );
                const hasSpaceActions = group.canOpenSpaceSettings;
                return (
                  // biome-ignore lint/a11y/noStaticElementInteractions: Move and reorder menus provide keyboard alternatives to this drop target.
                  <div
                    key={group.key}
                    data-sidebar-group={group.key}
                    onDragOver={(event) => {
                      if (
                        (draggedSection &&
                          group.sectionId &&
                          draggedSection.spaceId === group.spaceId) ||
                        (draggedChat &&
                          draggedChat.chat.spaceId === group.spaceId &&
                          group.kind !== "pinned")
                      ) {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        sidebarAnnouncements.target(displayTitle ?? t`Unassigned`);
                      }
                    }}
                    onDrop={(event) => {
                      if (
                        draggedSection &&
                        group.sectionId &&
                        draggedSection.spaceId === group.spaceId
                      ) {
                        event.preventDefault();
                        const settle = sidebarAnnouncements.accept();
                        void reorderSection(draggedSection.id, group.sectionId, group.spaceId).then(
                          (moved) => settle(moved ? true : "cancelled"),
                          (error) => {
                            settle(false);
                            reportSidebarError(error);
                          },
                        );
                      } else if (
                        draggedChat &&
                        draggedChat.chat.spaceId === group.spaceId &&
                        group.kind !== "pinned"
                      ) {
                        event.preventDefault();
                        const settle = sidebarAnnouncements.accept();
                        void moveChatToSection(draggedChat, group.sectionId).then(
                          (moved) => settle(moved ? true : "cancelled"),
                          (error) => {
                            settle(false);
                            reportSidebarError(error);
                          },
                        );
                      }
                      setDraggedChat(null);
                      setDraggedSection(null);
                      setDraggedBotId(null);
                    }}
                  >
                    {followsPinned ? (
                      <div
                        data-sidebar-pinned-separator
                        className={`my-3 border-t border-sidebar-border ${compactSidebar ? "mx-3" : "mx-2"}`}
                      />
                    ) : null}
                    {!compactSidebar && spaces.length > 1 && firstInSpace ? (
                      <div className="pt-3 pb-0.5">
                        <SidebarSectionHeader
                          title={group.spaceName}
                          count={0}
                          collapsed={false}
                          collapsible={false}
                          onToggle={() => {
                            if (group.emptySpaceId)
                              openSpaceChat(group.emptySpaceId, "/onboarding");
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            if (!hasSpaceActions) return;
                            spaceMenuAnchor.current = event.currentTarget;
                            setSpaceMenu({
                              id: group.spaceId,
                              position: { x: event.clientX, y: event.clientY },
                            });
                          }}
                          onKeyDown={(event) => {
                            if (
                              !hasSpaceActions ||
                              !(
                                event.key === "ContextMenu" ||
                                (event.shiftKey && event.key === "F10")
                              )
                            )
                              return;
                            event.preventDefault();
                            const rect = event.currentTarget.getBoundingClientRect();
                            spaceMenuAnchor.current = event.currentTarget;
                            setSpaceMenu({
                              id: group.spaceId,
                              position: { x: rect.left, y: rect.bottom },
                            });
                          }}
                        />
                      </div>
                    ) : null}
                    {!compactSidebar && displayTitle ? (
                      <div className="pt-3 pb-0.5">
                        {pinnedSection ? (
                          <div className="flex h-[30px] items-center px-2 text-xs text-muted-foreground">
                            {displayTitle}
                          </div>
                        ) : renameSectionTarget?.section.id === group.sectionId &&
                          renameSectionTarget.spaceId === group.spaceId ? (
                          <InlineSectionName
                            key={`${group.spaceId}:${group.sectionId}`}
                            defaultValue={renameSectionTarget.section.name}
                            existingNames={sectionsForSpace(group.spaceId)
                              .filter((section) => section.id !== group.sectionId)
                              .map((section) => section.name)}
                            onCancel={() => setRenameSectionTarget(null)}
                            onConfirm={async (name) => {
                              const target = renameSectionTarget;
                              await renameSection(target.section, group.spaceId, name);
                              setRenameSectionTarget((current) =>
                                current === target ? null : current,
                              );
                            }}
                          />
                        ) : (
                          <SidebarSectionHeader
                            {...sectionContextPress}
                            data-section-id={group.sectionId ?? undefined}
                            data-section-space-id={group.spaceId}
                            title={displayTitle}
                            count={group.bots.length}
                            collapsed={collapsed}
                            collapsible={collapsible}
                            aria-expanded={collapsible ? !collapsed : undefined}
                            aria-label={
                              collapsible
                                ? collapsed
                                  ? t`Expand ${displayTitle}, ${group.bots.length}`
                                  : t`Collapse ${displayTitle}`
                                : displayTitle
                            }
                            aria-controls={`sidebar-members-${group.collapseKey}`}
                            draggable={Boolean(group.sectionId)}
                            onDragStart={(event) => {
                              if (!group.sectionId) return;
                              event.stopPropagation();
                              sidebarAnnouncements.start(displayTitle);
                              setDraggedSection({ id: group.sectionId, spaceId: group.spaceId });
                              event.dataTransfer.effectAllowed = "move";
                              event.dataTransfer.setData(
                                "application/x-coginebot-section",
                                group.sectionId,
                              );
                            }}
                            onDragEnd={() => {
                              sidebarAnnouncements.end();
                              setDraggedSection(null);
                            }}
                            onToggle={() => {
                              if (collapsible) toggleSidebarSection(group.collapseKey);
                            }}
                            onContextMenu={(event) => {
                              event.preventDefault();
                              if (group.sectionId)
                                openSectionMenu(
                                  group.sectionId,
                                  group.spaceId,
                                  event.currentTarget,
                                  {
                                    x: event.clientX,
                                    y: event.clientY,
                                  },
                                );
                              else if (group.kind !== "unassigned" && hasSpaceActions) {
                                spaceMenuAnchor.current = event.currentTarget;
                                setSpaceMenu({
                                  id: group.spaceId,
                                  position: { x: event.clientX, y: event.clientY },
                                });
                              }
                            }}
                            onKeyDown={(event) => {
                              if (
                                event.key === "ContextMenu" ||
                                (event.shiftKey && event.key === "F10")
                              ) {
                                event.preventDefault();
                                if (!group.sectionId) return;
                                const rect = event.currentTarget.getBoundingClientRect();
                                openSectionMenu(
                                  group.sectionId,
                                  group.spaceId,
                                  event.currentTarget,
                                  {
                                    x: rect.left,
                                    y: rect.bottom,
                                  },
                                );
                              } else if (event.key === "F2" && group.sectionId) {
                                event.preventDefault();
                                const section = sectionsForSpace(group.spaceId).find(
                                  (section) => section.id === group.sectionId,
                                );
                                if (section)
                                  setRenameSectionTarget({ section, spaceId: group.spaceId });
                              }
                            }}
                          />
                        )}
                      </div>
                    ) : null}
                    <div id={`sidebar-members-${group.collapseKey}`} hidden={collapsed}>
                      {!collapsed &&
                        nestedRows.map(({ item, depth, hasChildren, parentId }) => {
                          const parentCollapsed =
                            hasChildren && collapsedRosterParents.has(item.chat.id);
                          const selected =
                            (item.kind === "bot" && !inGroup && active?.id === item.chat.id) ||
                            (item.kind === "group" && inGroup && activeGroup?.id === item.chat.id);
                          const holdingLine =
                            item.kind === "bot"
                              ? formatBotHoldingSummary(holdingSummaries[item.chat.id])
                              : null;
                          const memberChat =
                            item.kind === "bot" && item.chat.chatAccess?.kind === "member";
                          const rosterLine =
                            holdingLine ??
                            (item.kind === "bot" && item.chat.preview === USAGE_COMMAND
                              ? t`Usage and performance`
                              : (item.chat.preview ?? ""));
                          const summary =
                            item.kind === "bot" ? holdingSummaries[item.chat.id] : undefined;
                          return (
                            <div
                              key={`${item.kind}:${item.chat.id}`}
                              className="group/row relative"
                              style={{
                                opacity:
                                  item.kind === "bot" && draggedBotId === item.chat.id ? 0.55 : 1,
                              }}
                            >
                              {hasChildren && !compactSidebar ? (
                                <span
                                  className="absolute inset-y-0 z-10 flex w-3.5 items-center justify-center"
                                  style={{ insetInlineStart: `${10 + depth * 14}px` }}
                                >
                                  <button
                                    type="button"
                                    aria-expanded={!parentCollapsed}
                                    aria-label={
                                      parentCollapsed
                                        ? t`Expand ${item.chat.name}`
                                        : t`Collapse ${item.chat.name}`
                                    }
                                    className="inline-flex size-3.5 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                                    onClick={() => toggleRosterParent(item.chat.id)}
                                  >
                                    <ChevronDown
                                      size={12}
                                      strokeWidth={2}
                                      className={`transition-transform ${
                                        parentCollapsed ? "-rotate-90" : ""
                                      }`}
                                      aria-hidden="true"
                                    />
                                  </button>
                                </span>
                              ) : null}
                              <ConversationRow
                                {...rowContextPress}
                                data-roster-space-id={group.spaceId}
                                draggable={!memberChat}
                                data-roster-bot-id={item.kind === "bot" ? item.chat.id : undefined}
                                data-roster-group-id={
                                  item.kind === "group" ? item.chat.id : undefined
                                }
                                data-roster-depth={
                                  item.kind === "bot" && treeActive ? depth : undefined
                                }
                                aria-keyshortcuts={
                                  item.kind === "bot" && !memberChat
                                    ? "Alt+ArrowUp Alt+ArrowDown"
                                    : undefined
                                }
                                onDragStart={(event) => {
                                  sidebarAnnouncements.start(item.chat.name);
                                  setDraggedChat(item);
                                  if (item.kind === "bot") setDraggedBotId(item.chat.id);
                                  event.dataTransfer.effectAllowed = "move";
                                  event.dataTransfer.setData("text/plain", item.chat.id);
                                }}
                                onDragOver={(event) => {
                                  if (
                                    item.kind === "bot" &&
                                    !memberChat &&
                                    draggedBotId &&
                                    groupBotIds.includes(draggedBotId) &&
                                    rosterParent.get(draggedBotId) === parentId
                                  ) {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    event.dataTransfer.dropEffect = "move";
                                    sidebarAnnouncements.target(item.chat.name);
                                  }
                                }}
                                onDrop={(event) => {
                                  if (
                                    item.kind !== "bot" ||
                                    memberChat ||
                                    !draggedBotId ||
                                    rosterParent.get(draggedBotId) !== parentId
                                  )
                                    return;
                                  event.preventDefault();
                                  event.stopPropagation();
                                  reorderRosterBot(draggedBotId, item.chat.id, groupBotIds);
                                  setDraggedBotId(null);
                                  setDraggedChat(null);
                                }}
                                onDragEnd={() => {
                                  sidebarAnnouncements.end();
                                  setDraggedBotId(null);
                                  setDraggedChat(null);
                                }}
                                onKeyDown={(event) => {
                                  if (
                                    event.key === "ContextMenu" ||
                                    (event.shiftKey && event.key === "F10")
                                  ) {
                                    if (item.chat.spaceId !== bootstrapMe?.spaceId) return;
                                    event.preventDefault();
                                    botMenuAnchor.current = event.currentTarget;
                                    const rect = event.currentTarget.getBoundingClientRect();
                                    setBotMenu({
                                      kind: item.kind,
                                      id: item.chat.id,
                                      position: { x: rect.left, y: rect.bottom },
                                    });
                                    return;
                                  }
                                  if (
                                    item.kind !== "bot" ||
                                    memberChat ||
                                    !event.altKey ||
                                    (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                                  )
                                    return;
                                  const siblings = siblingBotIds(parentId);
                                  const index = siblings.indexOf(item.chat.id);
                                  const target =
                                    siblings[index + (event.key === "ArrowUp" ? -1 : 1)];
                                  if (!target) return;
                                  event.preventDefault();
                                  reorderRosterBot(item.chat.id, target, groupBotIds);
                                }}
                                onClick={() => {
                                  const target =
                                    item.kind === "bot"
                                      ? { botId: item.chat.id }
                                      : { groupId: item.chat.id };
                                  const path =
                                    item.kind === "bot"
                                      ? `/app/${item.chat.id}`
                                      : `/app/g/${item.chat.id}`;
                                  const messageId = item.chat.attentionMessageId;
                                  if (item.chat.spaceId === bootstrapMe?.spaceId) {
                                    setPeerConversation(null);
                                    manuallyUnread.current.delete(item.chat.id);
                                    readVisibleGroups.current.delete(item.chat.id);
                                    if (selected) {
                                      void setConversationUnread(target, false).catch(
                                        () => undefined,
                                      );
                                      if (messageId)
                                        void jumpToMessage({
                                          ...target,
                                          messageId,
                                          attention: true,
                                        }).catch(() => undefined);
                                      else openSpaceChat(item.chat.spaceId, path);
                                      return;
                                    }
                                  }
                                  openSpaceChat(
                                    item.chat.spaceId,
                                    messageId
                                      ? `${path}?m=${encodeURIComponent(messageId)}&attention=1`
                                      : path,
                                  );
                                }}
                                onContextMenu={(event) => {
                                  if (item.chat.spaceId !== bootstrapMe?.spaceId) return;
                                  event.preventDefault();
                                  botMenuAnchor.current = event.currentTarget;
                                  setBotMenu({
                                    kind: item.kind,
                                    id: item.chat.id,
                                    position: { x: event.clientX, y: event.clientY },
                                  });
                                }}
                                name={item.chat.name}
                                pinned={pinnedSection}
                                preview={rosterLine}
                                previewWarning={Boolean(
                                  summary?.ownerAttentionTitle || summary?.attentionTitle,
                                )}
                                bot={item.kind === "bot"}
                                compact={compactSidebar}
                                selected={selected}
                                unread={item.chat.unread}
                                approvalPending={Boolean(item.chat.attentionMessageId)}
                                className={
                                  item.kind === "bot"
                                    ? "cursor-grab active:cursor-grabbing"
                                    : undefined
                                }
                                style={
                                  treeActive && !compactSidebar
                                    ? { paddingInlineStart: `${24 + depth * 14}px` }
                                    : undefined
                                }
                                avatar={
                                  item.kind === "bot" ? (
                                    <BotAvatar
                                      color={item.chat.color}
                                      identity={item.chat.id}
                                      size={36}
                                      status={item.chat.status}
                                    />
                                  ) : (
                                    <GroupAvatar
                                      members={
                                        item.chat.id === activeSnapshot?.groupId
                                          ? (activeSnapshot.members ?? item.chat.members)
                                          : item.chat.members
                                      }
                                      size={36}
                                    />
                                  )
                                }
                              />
                              {selected &&
                              item.kind === "bot" &&
                              !compactSidebar &&
                              active &&
                              activeBotGroups.length > 0 ? (
                                <div
                                  className="ms-10 border-s border-border ps-2"
                                  data-testid="selected-bot-conversations"
                                >
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="w-full justify-between px-2 font-normal"
                                    onClick={() => setPeerConversation(null)}
                                  >
                                    <MessageSquare className="size-3.5 text-muted-foreground" />
                                    <span className="flex-1 text-start">
                                      <Trans>Main chat</Trans>
                                    </span>
                                    <span className="text-muted-foreground">
                                      {formatRelativeTime(active.updatedAt)}
                                    </span>
                                  </Button>
                                  {activeBotGroups.map((group) => (
                                    <Link
                                      key={group.id}
                                      to={`/app/g/${group.id}`}
                                      className={buttonVariants({
                                        variant: "ghost",
                                        size: "xs",
                                        className: "w-full justify-start gap-1.5 px-2 font-normal",
                                      })}
                                    >
                                      <Users className="size-3.5 shrink-0 text-muted-foreground" />
                                      <span className="truncate">{group.name}</span>
                                    </Link>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                    </div>
                    {!compactSidebar &&
                    newSectionTarget?.chat.spaceId === group.spaceId &&
                    sidebarGroups[groupIndex + 1]?.spaceId !== group.spaceId
                      ? renderNewSectionName()
                      : null}
                  </div>
                );
              })}
            </>
          )}
          {sidebarError && !compactSidebar ? (
            <p role="alert" className="px-2 py-1 text-xs text-destructive">
              {sidebarError}
            </p>
          ) : null}
          {sidebarNotice && !compactSidebar ? (
            <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
              {sidebarNotice}
            </p>
          ) : null}
          {deletedSection && !compactSidebar ? (
            <div
              role="status"
              className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground"
            >
              <span>
                <Trans>Section deleted</Trans>
              </span>
              <button
                type="button"
                className="rounded px-1 py-1 text-foreground hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => void restoreSection(deletedSection).catch(reportSidebarError)}
              >
                <Trans>Undo</Trans>
              </button>
            </div>
          ) : null}
          {archivedBots.length + archivedGroups.length > 0 &&
          !showSpaceSearch &&
          !compactSidebar ? (
            <div className="mt-2 border-t border-border pt-2">
              <button
                type="button"
                aria-expanded={archivedOpen}
                onClick={() => setArchivedOpen((open) => !open)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13.5px] text-muted-foreground hover:bg-sidebar-accent"
              >
                <span>
                  <Trans>Archived</Trans>
                </span>
                <span>{archivedBots.length + archivedGroups.length}</span>
              </button>
              {archivedOpen ? (
                <>
                  {archivedBots.map((bot) => (
                    <div key={bot.id} className="flex items-center gap-2 rounded-lg px-2.5 py-2">
                      <BotAvatar
                        color={bot.color}
                        identity={bot.id}
                        size={28}
                        status={bot.status}
                      />
                      <span
                        className="min-w-0 flex-1 truncate text-[14px] text-foreground/75"
                        dir="auto"
                      >
                        {bot.name}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void rpc.bots.restore({ botId: bot.id }).then(() => refreshBots(true))
                        }
                      >
                        <Trans>Restore</Trans>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-destructive hover:text-destructive"
                        aria-label={t`Delete ${bot.name}`}
                        onClick={() => setDeleteTarget(bot)}
                      >
                        <Trans>Delete</Trans>
                      </Button>
                    </div>
                  ))}
                  {archivedGroups.map((group) => (
                    <div key={group.id} className="flex items-center gap-2 rounded-lg px-2.5 py-2">
                      <GroupAvatar members={group.members} size={28} />
                      <span
                        className="min-w-0 flex-1 truncate text-[14px] text-foreground/75"
                        dir="auto"
                      >
                        {group.name}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void rpc.groups
                            .restore({ groupId: group.id })
                            .then(() => refreshBots(true))
                        }
                      >
                        <Trans>Restore</Trans>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-destructive hover:text-destructive"
                        aria-label={t`Delete ${group.name}`}
                        onClick={() => setDeleteGroupTarget(group)}
                      >
                        <Trans>Delete</Trans>
                      </Button>
                    </div>
                  ))}
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        <div
          className={`mx-2.5 flex shrink-0 border-t border-border px-1.5 ${compactSidebar ? "flex-col items-center gap-1 py-2" : "h-[60px] items-center justify-between"}`}
        >
          <Button
            variant="ghost"
            size="sm"
            data-testid="bot-workbench"
            aria-label={t`Bots`}
            title={t`Bots`}
            onClick={() => navigate("/app/bots")}
          >
            <Workflow size={16} />
            {!compactSidebar && <Trans>Bots</Trans>}
          </Button>
          <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <PopoverTrigger
              data-testid="user-menu-trigger"
              aria-label={userName}
              title={userName}
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-lg hover:bg-sidebar-hover",
                compactSidebar ? "size-10 justify-center" : "h-9 flex-1 px-2 text-start",
              )}
            >
              {compactSidebar ? (
                <UserRound size={20} aria-hidden="true" />
              ) : (
                <span className="truncate text-sm font-medium">{userName}</span>
              )}
            </PopoverTrigger>
            {menuOpen ? (
              <PopoverContent
                side="top"
                align="start"
                className="w-56 max-w-[calc(100vw-2rem)] gap-0 rounded-xl p-1.5 text-[12px] data-closed:animate-none"
              >
                <span className="block truncate px-2.5 py-2 text-[12px] font-medium text-foreground">
                  {userName}
                </span>
                <div className="mb-1 border-t border-border" />
                {bootstrapMe?.ticketBoardEnabled ? (
                  <Button
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                    onClick={() => {
                      setMenuOpen(false);
                      navigate("/app/board");
                    }}
                  >
                    <SquareKanban size={16} className="text-muted-foreground" />
                    <Trans>Board</Trans>
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  onClick={() => {
                    setMenuOpen(false);
                    openSettings("general");
                  }}
                  aria-label={t`Settings`}
                >
                  <Settings size={16} className="text-muted-foreground" />
                  <Trans>Settings</Trans>
                </Button>
                <Button
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  onClick={() => {
                    setMenuOpen(false);
                    openSettings("usage");
                  }}
                  aria-label={t`Usage`}
                >
                  <Gauge size={16} className="text-muted-foreground" />
                  <Trans>Usage</Trans>
                </Button>
                <Button
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  onClick={() => {
                    setMenuOpen(false);
                    openSettings("integrations");
                  }}
                >
                  <LayoutGrid size={16} className="text-muted-foreground" />
                  <Trans>Integrations</Trans>
                </Button>
                <Button
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  aria-pressed={activityMode}
                  data-activity-mode={activityMode ? "on" : "off"}
                  onClick={() => {
                    if (!activityMode) {
                      expandSidebar();
                      setQuery("");
                    }
                    toggleActivityMode();
                    setMenuOpen(false);
                  }}
                >
                  <Bell
                    size={16}
                    className="text-muted-foreground"
                    fill={activityMode ? "currentColor" : "none"}
                  />
                  <Trans>Activity</Trans>
                  {activityMode ? (
                    <Check size={14} className="ms-auto text-muted-foreground" />
                  ) : null}
                </Button>
                {archivedBots.length + archivedGroups.length > 0 ? (
                  <Button
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                    onClick={() => {
                      setMenuOpen(false);
                      expandSidebar();
                      setQuery("");
                      setArchivedOpen(true);
                    }}
                  >
                    <Box size={16} className="text-muted-foreground" />
                    <Trans>Archived</Trans>
                  </Button>
                ) : null}
                <div className="my-1 border-t border-border" />
                <Button
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 text-[12px] font-normal"
                  onClick={() => {
                    discardRejectedComposerDraft();
                    clearComposerDrafts();
                    composerSendAttempts.clear();
                    void authClient.signOut().then(() => {
                      clearSpaceSelection();
                      navigate("/");
                    });
                  }}
                >
                  <LogOut size={16} className="text-muted-foreground" />
                  <Trans>Log out</Trans>
                </Button>
              </PopoverContent>
            ) : null}
          </Popover>
          <button
            type="button"
            data-testid="sidebar-files-trigger"
            aria-label={t`Files`}
            title={t`Files`}
            onClick={() => {
              setMobileSidebarOpen(false);
              navigate("/app/artifacts");
            }}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <Folder size={16} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </aside>

      {/* Keep the composer's z-index inside the chat so phone overlays like the side panel cover it. */}
      <main
        ref={chatColumn}
        data-beside-computer={besideComputer || undefined}
        aria-hidden={chatCovered || undefined}
        inert={chatCovered}
        style={{
          width: peerFullPage ? layout.panelWidth : undefined,
          // The sidebar and panel can finish their width transitions on different frames.
          minWidth: isDesktop && !peerFullPage ? MIN_CHAT_WIDTH : undefined,
        }}
        className={cn(
          "@container/conversation isolate flex min-w-0 flex-1 flex-col bg-background",
          peerFullPage ? "pointer-events-none invisible absolute inset-y-0 end-0" : "relative",
          besideComputer && "fixed inset-y-0 start-0 z-40 w-96 flex-none border-e border-border",
        )}
      >
        {slackEntryUnavailable ? (
          <p
            role="alert"
            className="border-b border-border px-3 py-2 text-sm text-destructive sm:px-5"
          >
            <Trans>This Space is unavailable</Trans>
          </p>
        ) : null}
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
          data-testid="reply-announcement"
        >
          {replyAnnouncement}
        </div>
        {/* Inside main so the composer and its menus stay above it. */}
        {!mobileSidebarOpen ? (
          <div
            data-testid="mobile-sidebar-swipe-edge"
            aria-hidden="true"
            className="absolute bottom-20 start-0 top-16 z-20 w-8 touch-none md:hidden"
          />
        ) : null}
        <div className="conversation-with-progress relative flex min-h-0 flex-1 flex-col">
          <div
            className={cn(
              "app-drag workspace-header flex items-center justify-between gap-3 px-3 md:ps-[22px] md:pe-4",
              inNewChat && "h-auto min-h-14 items-start py-3",
              besideComputer && "border-b border-sidebar-border",
              besideComputer && reserveWindowButtons && "md:ps-24",
            )}
          >
            {inNewChat ? (
              <>
                <ChatRecipients
                  bots={bots.filter((bot) => bot.chatAccess?.kind !== "member")}
                  selectedBotIds={pendingChat.botIds}
                  disabled={!bootstrapMe || sending || Boolean(pendingChat.groupId)}
                  onSelectedBotIdsChange={(botIds) => {
                    setPendingChat((current) => ({
                      ...current,
                      botIds,
                      creation: null,
                      creationNonce: newClientNonce(),
                    }));
                    setSendError(null);
                  }}
                />
                <button
                  type="button"
                  data-testid="chat-close"
                  title={t`Close chat`}
                  aria-label={t`Close chat`}
                  onClick={closeNewChat}
                  className="app-no-drag grid size-8 shrink-0 self-start place-items-center rounded-lg text-muted-foreground hover:bg-accent"
                >
                  <X size={17} />
                </button>
              </>
            ) : (
              <>
                <div className="flex min-w-0 items-center gap-2">
                  <div className="app-no-drag flex min-w-0 items-center gap-3">
                    <button
                      type="button"
                      aria-label={t`Open navigation`}
                      onClick={() => setMobileSidebarOpen(true)}
                      className="app-no-drag grid h-8 w-8 shrink-0 place-items-center rounded-lg text-foreground/75 hover:bg-accent md:hidden"
                    >
                      <Menu size={19} strokeWidth={1.7} />
                    </button>
                    {active || inGroup ? (
                      <button
                        type="button"
                        data-testid="bot-settings-trigger"
                        aria-label={inGroup ? t`Group settings` : active?.name}
                        aria-describedby={
                          !inGroup && active?.title ? "workspace-bot-title" : undefined
                        }
                        onClick={() => setPanel(inGroup ? "group-settings" : "settings")}
                        className="app-no-drag flex min-w-7 items-center gap-3"
                      >
                        {inGroup ? (
                          <GroupAvatar members={groupMembers} size={28} />
                        ) : active ? (
                          <BotAvatar
                            color={active.color}
                            identity={active.id}
                            size={28}
                            status={active.status}
                          />
                        ) : null}
                        {!inGroup ? (
                          <span className="flex min-w-0 items-baseline gap-2">
                            <span
                              className="min-w-0 truncate text-[15px] font-medium text-foreground"
                              dir="auto"
                            >
                              {active?.name ?? t`Select a bot`}
                            </span>
                            {active?.title ? (
                              <span
                                id="workspace-bot-title"
                                className="hidden truncate text-[13px] text-fg2 md:inline"
                              >
                                {active.title}
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </button>
                    ) : null}
                    {inGroup ? (
                      <GroupTitle
                        key={activeGroup?.id ?? groupId}
                        className="text-[15px]"
                        name={activeGroup?.name ?? activeSnapshot?.groupName ?? t`Group`}
                        onRename={async (name) => {
                          const actor = groupSettingsActor.current;
                          const updated = await rpc.groups.update({ groupId: groupId!, name });
                          if (!updated?.id || updated.id !== groupId)
                            throw new Error(t`Could not save group`);
                          applySavedGroupUpdate(updated, actor);
                        }}
                      />
                    ) : null}
                    {inGroup && groupMembers.length > 0 ? (
                      <span className="hidden shrink-0 text-[13px] text-fg2 md:inline">
                        <Plural value={groupMembers.length} one="# bot" other="# bots" />
                      </span>
                    ) : null}
                  </div>
                </div>
                <div
                  className={
                    besideComputer
                      ? "hidden"
                      : "flex shrink-0 items-center gap-1 @max-xl/conversation:gap-0.5 @max-xl/conversation:*:min-w-8 @max-xl/conversation:*:px-1.5"
                  }
                >
                  {active?.chatAccess?.kind === "member" ? (
                    <Button
                      className="app-no-drag"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        navigate(`/app/artifacts?botId=${encodeURIComponent(active.id)}`)
                      }
                    >
                      <Trans>Files</Trans>
                    </Button>
                  ) : (
                    <>
                      {!inGroup && active ? (
                        <Button
                          className="app-no-drag h-8 rounded-lg px-2.5 text-fg2 aria-pressed:bg-accent aria-pressed:text-foreground"
                          variant="ghost"
                          size="sm"
                          title={t`Bot messages`}
                          aria-pressed={showBotMessages}
                          onClick={() => {
                            const enabled = !showBotMessages;
                            if (!enabled && peerConversation) closeConversationPanel();
                            setShowBotMessages(enabled);
                            writeBotMessagesPreference(enabled);
                          }}
                        >
                          <MessagesSquare className="size-4 @xl/conversation:hidden" />
                          <span className="@max-xl/conversation:sr-only">
                            <Trans>Bot messages</Trans>
                          </span>
                        </Button>
                      ) : null}
                      {!inGroup && active ? (
                        <Button
                          className="app-no-drag h-8 rounded-lg px-2.5 text-fg2 aria-expanded:bg-accent aria-expanded:text-foreground"
                          variant="ghost"
                          size="sm"
                          title={t`On hand`}
                          aria-expanded={panel === "on-hand" && panelVisible}
                          onClick={() => {
                            setOnHandSelection(undefined);
                            setPanel(panel === "on-hand" && panelVisible ? null : "on-hand");
                          }}
                        >
                          <ListTodo className="size-4 @xl/conversation:hidden" />
                          <span className="@max-xl/conversation:sr-only">
                            <Trans>On hand</Trans>
                          </span>
                          {onHandCount > 0 ? (
                            <span className="text-xs tabular-nums text-muted-foreground">
                              {onHandCount}
                            </span>
                          ) : null}
                        </Button>
                      ) : null}
                      {active || activeGroup ? (
                        <Button
                          className="app-no-drag h-8 rounded-lg px-2.5 text-fg2 aria-expanded:bg-accent aria-expanded:text-foreground"
                          variant="ghost"
                          size="sm"
                          title={t`Pages`}
                          aria-expanded={panel === "pages"}
                          onClick={() => setPanel(panel === "pages" ? null : "pages")}
                        >
                          <Layers className="size-4" />
                          <span className="@max-xl/conversation:sr-only">
                            <Trans>Pages</Trans>
                          </span>
                        </Button>
                      ) : null}
                    </>
                  )}
                  {!inGroup && active && (!isMemberChat || privateGrant) ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      title={t`Agent computer`}
                      aria-expanded={panel === "computer"}
                      onClick={() => {
                        const next = panel === "computer" ? null : "computer";
                        setPrivatePanel(privateGrant);
                        setPanel(next);
                        if (next === "computer" && active) {
                          // Refresh run/computer so Take control isn't stuck on a stale busyBotName.
                          void refreshThread(active.id).catch(() => undefined);
                        }
                      }}
                      className="app-no-drag h-8 rounded-lg px-2.5 text-fg2 aria-expanded:bg-accent aria-expanded:text-foreground"
                    >
                      <Monitor className="size-4" strokeWidth={1.6} />
                      <span className="hidden md:@xl/conversation:inline">
                        <Trans>Computer</Trans>
                      </span>
                    </Button>
                  ) : null}
                </div>
              </>
            )}
          </div>
          {bootstrapLoad.error ? (
            <LoadFailureNotice
              error={bootstrapLoad.error}
              cached={Boolean(bootstrapMe)}
              pending={bootstrapLoad.pending}
              onRetry={() => retryBootstrap.current()}
              onRecoverSpace={() => {
                clearSpaceSelection();
                retryBootstrap.current();
              }}
              onSignIn={() => {
                const owner = settingsOwner;
                const sessionId = session.data?.session.id;
                const targetId = groupId ?? botId;
                if (userId && sessionId && targetId)
                  prepareRejectedComposerDraft(
                    {
                      apiOrigin: window.location.origin,
                      userId,
                      sessionId,
                      selectionId: selectedSpaceId(),
                      selectionGeneration: currentSpaceSelectionGeneration(),
                      targetKind: groupId ? "group" : "bot",
                      targetId,
                      sharedChat,
                    },
                    previewMessageText,
                  );
                setBootstrapLoad((value) => ({ ...value, pending: true }));
                // The ordinary session wipe still runs; only verified editable content is held in RAM.
                void authClient
                  .signOut()
                  .then((result) => {
                    if (committedSettingsOwner.current !== owner) return;
                    if (result?.error) {
                      cancelPreparedRejectedComposerDraft();
                      setBootstrapLoad((value) => ({ ...value, pending: false }));
                      return;
                    }
                    navigate("/sign-in", { replace: true });
                  })
                  .catch(() => {
                    if (committedSettingsOwner.current === owner) {
                      cancelPreparedRejectedComposerDraft();
                      setBootstrapLoad((value) => ({ ...value, pending: false }));
                    }
                  });
              }}
            />
          ) : !bootstrapMe ? (
            <div
              role="status"
              data-testid="bootstrap-status"
              className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4 text-[13px] text-fg2 md:px-[22px]"
            >
              <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
              <span className="flex-1 truncate">
                {bootstrapLoad.error && !isRecoverableReadError(bootstrapLoad.error)
                  ? errorText(bootstrapLoad.error, t`Could not load this chat.`)
                  : t`Waiting for connection`}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={bootstrapLoad.pending}
                onClick={() => retryBootstrap.current()}
              >
                <Trans>Retry now</Trans>
              </Button>
            </div>
          ) : !inNewChat &&
            (threadDisconnected ||
              (!active && !activeSnapshot && currentThreadConnection?.status === "loading")) ? (
            <div
              role="status"
              data-testid="connection-status"
              className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4 text-[13px] text-fg2 md:px-[22px]"
            >
              <TriangleAlert
                aria-hidden="true"
                className={cn(
                  "size-4 shrink-0",
                  currentThreadConnection?.status === "failed"
                    ? "text-destructive"
                    : "text-warning",
                )}
              />
              <span className="flex-1 truncate">
                {currentThreadConnection?.error ??
                  (activeSnapshot ? t`Reconnecting` : t`Waiting for connection`)}
              </span>
              <Button variant="ghost" size="sm" onClick={retryCurrentThread}>
                <Trans>Retry now</Trans>
              </Button>
            </div>
          ) : null}
          {chain.active ? (
            <div className="conversation-gutter flex h-10 shrink-0 items-center gap-2 border-b border-border text-sm">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t`Back to chat`}
                title={t`Back to chat`}
                onClick={chain.close}
              >
                <ArrowLeft className="size-4 rtl:rotate-180" />
              </Button>
              <span className="font-medium">
                <Trans>Replies</Trans>
              </span>
              {chain.loading ? (
                <span role="status" className="text-xs text-muted-foreground">
                  <Trans>Loading…</Trans>
                </span>
              ) : null}
              {chain.failed ? (
                <Button size="sm" variant="outline" onClick={chain.retry}>
                  <Trans>Retry now</Trans>
                </Button>
              ) : null}
            </div>
          ) : null}
          {inNewChat ? (
            <div data-testid="pending-group-chat" className="min-h-0 flex-1" />
          ) : !active && !activeGroup && initialBotsLoaded ? (
            <div className="grid flex-1 place-items-center px-6">
              <div className="flex flex-col items-center gap-3 text-center">
                <div className="grid size-16 place-items-center rounded-[18px] bg-muted text-fg2">
                  <Plus size={27} aria-hidden="true" />
                </div>
                <h1 className="text-xl font-semibold">
                  <Trans>Create your first bot</Trans>
                </h1>
                <p className="text-sm text-fg2">
                  <Trans>Give it a name and a job.</Trans>
                </p>
                <Button disabled={!bootstrapMe} onClick={() => setPanel("create")}>
                  <Plus size={16} aria-hidden="true" />
                  <Trans>Create new Bot</Trans>
                </Button>
              </div>
            </div>
          ) : (
            <Transcript
              key={chain.anchor ?? activeSnapshot?.threadId ?? cachedTranscript?.threadId}
              initialScrollTop={
                !chain.active && chainScope && chainReturn.current?.scope === chainScope
                  ? chainReturn.current.top
                  : undefined
              }
              scrollRef={messageScroll}
              paused={peerFullPage || (computerOpen && !besideComputer)}
              preserveFollowingOnPause={computerOpen && !peerFullPage}
              onScrollIntent={
                (peerConversation || selectedHelper) && !peerFullPage
                  ? invalidatePeerReadingPosition
                  : undefined
              }
              readOnly={Boolean(cachedTranscript)}
              loading={Boolean(
                bootstrapMe && active && !activeSnapshot && !cachedTranscript && threadReadPending,
              )}
              botName={active?.name}
              singleBot={inGroup ? undefined : active}
              scrollRequest={scrollRequest}
              onScrollRequestHandled={clearScrollRequest}
              sentMessageSeq={
                sentMessageScroll?.scope === draftScopeKey ? sentMessageScroll.seq : null
              }
              onSentMessageScrolled={clearSentMessageScroll}
              artifactTarget={transcriptArtifactTarget}
              memberGrant={activeSnapshot?.memberGrant}
              messages={displayMessages}
              peerReplyTimes={peerReplyTimes}
              groupReplyTimes={inGroup ? groupReplyTimes : undefined}
              pageProjection={pageProjection}
              showToolActivity={showToolActivity}
              hasOlder={
                chain.active
                  ? chain.hasOlder
                  : activeSnapshot?.olderCursor != null ||
                    currentHoldingTimeline?.olderRunCursor != null
              }
              loadingOlder={
                chain.active
                  ? chain.loadingOlder
                  : loadingOlder ||
                    (loadingHoldingScope !== null && loadingHoldingScope === panelStorageKey)
              }
              holdingItems={currentOnHand?.items}
              holdingActivity={chain.active ? undefined : holdingActivity}
              onOpenHolding={requestOnHand}
              answerableAskMessageId={answerableAskMessageId}
              answerableApprovalMessageIds={answerableApprovalMessageIds}
              workingStatus={chain.active ? undefined : workingStatus}
              quotaWaits={quotaWaits}
              onLoadOlder={async () => {
                if (chain.active) return chain.loadOlder();
                const [messages, runs] = await Promise.all([loadOlder(), loadOlderHoldingRuns()]);
                return Boolean(messages || runs);
              }}
              onOpenBot={openBot}
              onOpenLink={openChatLink}
              onAnswer={answerMessage}
              delegatedApprovals={delegatedApprovals}
              onAnswerDelegated={answerDelegated}
              onReply={(message) => {
                if (replyTarget?.id.startsWith("subagent:")) setSendError(null);
                setReplyTarget(message);
                setReplyQuote(null);
              }}
              onQuote={(message, quote) => {
                setReplyTarget(message);
                setReplyQuote(quote);
              }}
              onReact={reactToMessage}
              onJumpToMessage={jumpToReplyMessage}
              onOpenReplyChain={chain.active || !chainScope ? undefined : openReplyChain}
              subagentDetails={subagentDetails}
              selectedPeerReceiptId={peerConversation?.receiptId}
              onOpenPeerMessages={(peer, trigger) => {
                const originBotId = peer.botId ?? active?.id;
                if (!originBotId || !draftScopeKey) return;
                if (peerConversation?.receiptId === peer.receiptId) {
                  closeConversationPanel();
                  return;
                }
                peerTrigger.current = trigger;
                prepareConversationPanel(true);
                setPeerConversation({ ...peer, botId: originBotId, scope: draftScopeKey });
              }}
              memberName={resolveTranscriptMemberName}
              peerBot={resolveTranscriptBot}
              mentionTargets={composerMentionTargets}
              onRefresh={refreshActiveThread}
              onImageEditSent={imageMessageSent}
              onBotChanged={refreshBots}
              onConnectionsChanged={connectionsChanged}
              modelConnected={
                bootstrapMe?.needsModel === false && !bootstrapMe.defaultModelUnavailable
              }
              onConnectModel={() => openSettings("models")}
              onReviewMcp={(serverId) => openSettings("integrations", "sources", serverId)}
              onManageWebsiteAccess={
                currentSpace?.canManageCollaboration
                  ? () => openSettings("confirmations")
                  : undefined
              }
              onAddRoutine={addChatRoutine}
              canSpeakBot={canSpeakBot}
              speakingMessageId={speakingMessageId}
              onSpeak={speakMessage}
              onOpenComputer={onOpenComputer}
            />
          )}
          {recordingSkill ? (
            <div className="px-6 pb-2 text-center text-[13px] text-destructive">
              <Trans>Teaching in progress. Stop teaching before sending a new message.</Trans>
            </div>
          ) : null}
          {templateExample ? (
            <div className="px-6 pb-2">
              <Button
                variant="outline"
                disabled={sending || exampleTarget.blocked}
                onClick={insertTemplateExample}
              >
                <Trans>Try example</Trans>
              </Button>
            </div>
          ) : null}
          {active || activeGroup || inNewChat ? (
            <Composer
              pageSession={pages.session}
              draftKey={draftScopeKey}
              key={draftScopeKey}
              active={!peerFullPage}
              draftState={composerDraft}
              onDraftChange={updateComposerDraft}
              historyMessages={displayMessages}
              onLoadOlderHistory={activeSnapshot?.olderCursor == null ? undefined : loadOlder}
              activeName={
                inNewChat
                  ? pendingChat.botIds
                      .map((id) => bots.find((bot) => bot.id === id)?.name)
                      .filter(Boolean)
                      .join(", ")
                  : inGroup
                    ? (activeGroup?.name ?? activeSnapshot?.groupName)
                    : active?.name
              }
              running={composerRunning}
              disconnected={threadDisconnected}
              privateChatTarget={
                !inNewChat &&
                !inGroup &&
                !peerFullPage &&
                !cachedTranscript &&
                active &&
                active.chatAccess?.kind !== "member" &&
                activeSnapshot?.botId === active.id &&
                activeSnapshot.threadId &&
                !activeSnapshot.memberGrant &&
                !activeSnapshot.sharedChat
                  ? { botId: active.id, threadId: activeSnapshot.threadId, name: active.name }
                  : undefined
              }
              onScreenQuestionSent={imageMessageSent}
              disabled={
                !draftScopeKey ||
                (chain.active && !chain.target) ||
                Boolean(recordingSkill) ||
                (inNewChat && pendingChat.botIds.length === 0)
              }
              imageAdmissionTarget={
                !inNewChat
                  ? transcriptArtifactTarget
                  : pendingChat.groupId
                    ? { groupId: pendingChat.groupId }
                    : pendingChat.botIds.length > 1
                      ? { draftGroupBotIds: pendingChat.botIds }
                      : { botId: pendingChat.botIds[0] }
              }
              imageAdmissionRevision={JSON.stringify([
                active?.modelProvider,
                active?.modelId,
                active?.modelCredentialId,
                activeSnapshot?.run,
                panel,
              ])}
              pendingAttachments={activePendingAttachments}
              attachmentNotice={
                attachmentNotice?.scopeKey === draftScopeKey ? attachmentNotice.text : null
              }
              sendError={sendError ?? cleanupError}
              runError={displayedRunError}
              runErrorId={displayedRunErrorId}
              onAddKey={() => openSettings("models")}
              imageAdmissionMessages={activeSnapshot?.messages}
              chainTargetId={chain.target?.id}
              imageSendRefusal={
                imageSendRefusal?.draftKey === draftScopeKey &&
                imageSendRefusal?.version === composerDraft.version
                  ? imageSendRefusal
                  : undefined
              }
              onChooseImageModel={(targetBotId) => {
                const target = bots.find((bot) => bot.id === targetBotId);
                if (target && target.chatAccess?.kind !== "member")
                  openChatSettings({ botId: target.id });
                else openSettings("models");
              }}
              onRunErrorPresented={handleRunErrorPresented}
              onDismissError={dismissComposerError}
              sending={sending}
              sendPending={pendingSendScope !== null && pendingSendScope === draftScopeKey}
              fileInputRef={fileInputRef}
              onAttachmentPick={onAttachmentPick}
              onRemoveAttachment={removeAttachment}
              onSend={sendMessage}
              onStop={stopRun}
              onVoice={
                !inGroup && active && active.chatAccess?.kind !== "member"
                  ? () => {
                      if (!canSpeakBot(active.id)) {
                        openSettings("voice");
                        return;
                      }
                      startCall({
                        botId: active.id,
                        botName: active.name,
                        botColor: active.color,
                        transcribe: voiceStatus ? Boolean(voiceStatus.transcribe) : undefined,
                      });
                    }
                  : undefined
              }
              artifactTarget={transcriptArtifactTarget}
              replyTarget={activeReplyTarget}
              replyQuote={activeReplyQuote}
              replyTargetName={replyTargetName}
              onClearReply={clearReply}
              mentionTargets={active?.chatAccess?.kind === "member" ? [] : composerMentionTargets}
              agentSkills={selectBotSkills(agentSkills, composerSkillIds)}
              onSlashOpen={refreshAgentSkills}
              onSlashAction={(action) => {
                if (action === "chat-settings") {
                  setPanel(inGroup ? "group-settings" : "settings");
                  return;
                }
                if (action === "settings-general") {
                  openSettings("general");
                  return;
                }
                if (action === "settings-usage") {
                  openSettings("usage");
                }
              }}
            />
          ) : null}
          {floatingProgress ? progressCard : null}
        </div>
      </main>

      <PageViewHost bots={bots} groups={groups} />
      <CallCard onSettings={() => openSettings("voice")} />

      <ResizableSidePanel
        layout={layout}
        onWidthChange={resizePanel}
        open={panelVisible}
        covered={computerOpen}
        animateWidth={
          !responsiveOnHand && !peerConversation && !selectedHelper && !peerReadingPosition.current
        }
        fullPage={peerFullPage}
        panel={
          peerConversation
            ? "peer-messages"
            : activeHelper && panelVisible
              ? "subagent"
              : panelVisible
                ? (panel ?? "closed")
                : "closed"
        }
      >
        {activeHelper && panelVisible && (
          <SubagentPanel
            key={JSON.stringify([
              selectedHelper?.runId,
              selectedHelper?.messageId,
              activeHelper.agentId,
            ])}
            block={activeHelper}
            onClose={closeConversationPanel}
          />
        )}
        {peerConversation ? (
          <PeerMessagesPanel
            botId={peerConversation.botId}
            botName={resolveTranscriptBot(peerConversation.botId)?.name ?? active?.name ?? t`Bot`}
            botColor={resolveTranscriptBot(peerConversation.botId)?.color ?? FALLBACK_BOT_COLOR}
            peerBotId={peerConversation.peerBotId}
            peerBotName={peerConversation.peerBotName}
            peerBotColor={
              resolveTranscriptBot(peerConversation.peerBotId)?.color ?? FALLBACK_BOT_COLOR
            }
            messages={activeSnapshot?.messages ?? []}
            threadId={activeSnapshot?.threadId}
            groupId={groupId}
            spaceId={bootstrapMe?.spaceId}
            fullPage={peerFullPage}
            onOpenPeerChat={
              bots.some((bot) => bot.id === peerConversation.peerBotId)
                ? () => {
                    setPeerConversation(null);
                    openBot(peerConversation.peerBotId);
                  }
                : undefined
            }
            onClose={closeConversationPanel}
          />
        ) : null}
        {panel === "t3-session" && t3Session?.scope === panelStorageKey && bootstrapMe ? (
          <T3SessionPanel
            key={t3Session.openCount}
            session={t3Session.session}
            spaceId={bootstrapMe.spaceId}
            botId={onHandBotId}
            sessions={currentOnHand?.items?.flatMap((item) =>
              item.t3Session ? [item.t3Session] : [],
            )}
            onSelectSession={(nextSession) => {
              setT3Session((current) => (current ? { ...current, session: nextSession } : current));
            }}
            onOpenComputer={openComputer}
            onClose={() => setPanel(null)}
          />
        ) : null}
        {panel === "on-hand" && panelVisible && active ? (
          <OnHandPanel
            progress={floatingProgress ? null : progressCard}
            progressItemIds={
              floatingProgress ? undefined : progressView.activeRows.map(({ item }) => item.id)
            }
            key={panelStorageKey}
            bot={active}
            bots={bots}
            items={currentOnHand?.items}
            loadFailed={Boolean(currentOnHand?.failed)}
            selectedId={selectedHoldingId}
            onSelect={(id) => setOnHandSelection({ scope: panelStorageKey, id })}
            onClose={() => setPanel(null)}
            onMutate={updateOnHand}
            onOpenSession={openHoldingSession}
            routines={activeRoutines}
            onOpenRoutine={(routine) => {
              resetRoutineEditor(routine);
              setPanel("routine");
            }}
            askMessage={transcriptMessages.find((message) => message.id === answerableAskMessageId)}
            onAnswer={answerMessage}
            activityRevision={currentOnHand?.refreshCount ?? 0}
          />
        ) : null}
        {panel === "settings" && active ? (
          <BotSettings
            key={active.id}
            bot={active}
            onAudienceChange={async () => {
              if (active.chatAccess?.kind === "member") {
                commitSnapshot(null);
                setPanel(null);
              }
              await refreshBots();
            }}
            onFiles={() => navigate(`/app/artifacts?botId=${encodeURIComponent(active.id)}`)}
            memoryProviderConfigured={memoryProviderConfig != null}
            packageTools={
              creationSpaceId === active.spaceId ? (
                <BotPackageTools
                  botId={active.id}
                  spaceId={active.spaceId}
                  isCurrent={creationScope.scopeCurrent}
                />
              ) : undefined
            }
            packageSkills={
              creationSpaceId === active.spaceId ? (
                <BotPackageSkills
                  botId={active.id}
                  spaceId={active.spaceId}
                  isCurrent={creationScope.scopeCurrent}
                />
              ) : undefined
            }
            transferTools={
              creationSpaceId === active.spaceId ? (
                <DeploymentTransferTools
                  botId={active.id}
                  spaceId={active.spaceId}
                  isCurrent={creationScope.scopeCurrent}
                />
              ) : undefined
            }
            onSkillsChange={setAgentSkills}
            onSave={async ({ computerMode, ...patch }) => {
              const generation = currentSpaceSelectionGeneration();
              const options = { context: { spaceId: active.spaceId } };
              if (computerMode !== undefined) invalidateComputerBoot();
              const updated = await (computerMode === undefined
                ? rpc.bots.update(
                    {
                      botId: active.id,
                      ...patch,
                      ...(!(active.chatAccess?.kind === "creator" && active.chatAccess.shared) &&
                        BOT_CHAT_PROFILE_FIELDS.some((field) => field in patch) && {
                          requirePrivate: true as const,
                        }),
                    },
                    options,
                  )
                : rpc.bots.setComputer({ botId: active.id, mode: computerMode }, options)
              ).catch(async (error: unknown) => {
                if (
                  isReadAloudConflict(error) &&
                  generation === currentSpaceSelectionGeneration()
                ) {
                  await refreshBots().catch(() => undefined);
                }
                throw error;
              });
              if (generation === currentSpaceSelectionGeneration()) {
                setBots((current) => current.map((bot) => (bot.id === updated.id ? updated : bot)));
                await refreshBots().catch(() => undefined);
              }
              return updated;
            }}
            onReloadInstructions={async () => {
              const generation = currentSpaceSelectionGeneration();
              const latest = await rpc.bots.get(
                { botId: active.id },
                { context: { spaceId: active.spaceId } },
              );
              if (generation === currentSpaceSelectionGeneration()) {
                setBots((current) => current.map((bot) => (bot.id === latest.id ? latest : bot)));
              }
              return latest.instructions;
            }}
            onExport={async () => {
              const manifest = await rpc.export.botSettings(
                { botId: active.id },
                { context: { spaceId: active.spaceId } },
              );
              const blob = new Blob([JSON.stringify(manifest, null, 2)], {
                type: "application/json",
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `${active.name.toLowerCase().replace(/\s+/g, "-")}-export.json`;
              a.click();
              URL.revokeObjectURL(url);
            }}
            onClear={() => setClearTarget({ kind: "bot", chat: active })}
            onClose={() => setPanel(null)}
          />
        ) : null}
        {panel &&
        panel !== "settings" &&
        panel !== "t3-session" &&
        panel !== "on-hand" &&
        (active || activeGroup || panel === "create") ? (
          <div
            className={
              panel === "create"
                ? "h-full w-full overflow-hidden"
                : "rk-scroll h-full w-full overflow-y-auto px-5 py-[17px]"
            }
          >
            {panel !== "routine" &&
            panel !== "create" &&
            panel !== "create-group" &&
            panel !== "group-settings" ? (
              <div className="mb-4 flex items-center justify-between">
                <span className="text-[13.5px] text-muted-foreground">
                  {panel === "pages" ? (
                    <Trans>Pages</Trans>
                  ) : active ? (
                    panel === "computer" && savingWorkspace ? (
                      <Trans>Computer</Trans>
                    ) : computer?.state === "quarantined" ? (
                      <Trans>Computer status unconfirmed</Trans>
                    ) : computer?.state === "needs_recovery" ? (
                      <Trans>Computer needs recovery</Trans>
                    ) : computer?.state === "stopping" ? (
                      <Trans>Saving or stopping computer…</Trans>
                    ) : (
                      (computer?.state ?? active.status)
                    )
                  ) : (
                    <Trans>Group</Trans>
                  )}
                </span>
                <div className="flex gap-1">
                  {active &&
                  panel === "computer" &&
                  !computerOpen &&
                  computerPanelNeedsMaintenance(
                    computer?.state,
                    booting,
                    Boolean(computerScreenError),
                  ) ? (
                    <ComputerMaintenanceActions
                      key={privateGrant ?? active.id}
                      botId={active.id}
                      memberGrant={privateGrant}
                      computer={computer}
                      onChanging={invalidateComputerBoot}
                      onChanged={async () => {
                        if (privateGrant) recheckComputerStatus.current?.(active.id);
                        else await refreshThread(active.id);
                      }}
                    />
                  ) : null}
                  {active ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Show settings`}
                      onClick={() => setPanel("settings")}
                      className="text-muted-foreground"
                    >
                      <Settings size={16} strokeWidth={1.7} />
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t`Close panel`}
                    onClick={() => setPanel(null)}
                  >
                    <X size={16} strokeWidth={1.8} />
                  </Button>
                </div>
              </div>
            ) : null}
            {panel === "pages" ? (
              <PagesList
                botId={inGroup ? undefined : active?.id}
                groupId={inGroup ? groupId : undefined}
              />
            ) : null}
            {panel === "computer" && active ? (
              <div>
                <div
                  data-testid="computer-preview"
                  className={`group relative rounded-[14px] bg-background ${
                    showingRecoveryHint ? "" : "aspect-[16/10] overflow-hidden"
                  }`}
                >
                  {computerOpen ? (
                    <div className="grid h-full place-items-center text-sm text-muted-foreground/80">
                      <Trans>Open in full window</Trans>
                    </div>
                  ) : capPaused ? (
                    <div className="grid h-full place-items-center px-6 text-center text-sm">
                      <ComputerActiveLimit
                        computer={computer}
                        onContinue={() => void openComputer()}
                      />
                    </div>
                  ) : savingWorkspace ? (
                    <div className="grid h-full place-items-center px-6 text-center text-sm text-muted-foreground">
                      <WorkspaceSaveStatus computer={computer} />
                    </div>
                  ) : computer?.kind === "desktop" &&
                    !computerStateRequiresRecovery(computer.state) &&
                    computer.state !== "stopping" ? (
                    <DesktopKindEmptyState className="grid h-full place-items-center px-6 text-center text-sm text-muted-foreground/80" />
                  ) : computer?.state === "running" &&
                    screenPresented &&
                    embeddedScreenUrl &&
                    !computerScreenError ? (
                    <iframe
                      title={t`Bot screen preview`}
                      src={embeddedScreenUrl}
                      sandbox={screenIframeSandbox(embeddedScreenUrl)}
                      className="h-full w-full border-0 bg-black"
                      allow="clipboard-read; clipboard-write"
                      style={{ pointerEvents: "none" }}
                    />
                  ) : (
                    <div className="grid h-full place-items-center px-6 text-center text-sm text-muted-foreground/80">
                      {computerScreenError ??
                        (showComputerRecoveryHint ? (
                          <ComputersUnavailableHint
                            sandboxProvider={bootstrapMe?.sandboxProvider}
                            onRecovered={(sandboxProvider) => {
                              setBootstrapMe((prev) =>
                                prev ? { ...prev, sandboxProvider } : prev,
                              );
                              holdComputerRecovery();
                            }}
                            onRecoveryDismissed={releaseComputerRecovery}
                            onOpenComputerSettings={
                              bootstrapMe?.isDeploymentOwner === true
                                ? () => openSettings("computer")
                                : undefined
                            }
                          />
                        ) : (
                          computerPlaceholder(
                            computer?.state,
                            booting,
                            computerLabel(computer?.mode, active.name),
                          )
                        ))}
                    </div>
                  )}
                  {!capPaused &&
                  !computerScreenError &&
                  !showingRecoveryHint &&
                  !computerStateRequiresRecovery(computer?.state) &&
                  computer?.state !== "stopping" ? (
                    <button
                      type="button"
                      data-testid="computer-preview-open"
                      className="absolute inset-0 flex cursor-pointer items-center justify-center bg-overlay/40 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                      aria-label={t`Open`}
                      onClick={() => void openComputer()}
                    >
                      <span className="inline-flex items-center gap-2 rounded-full bg-overlay px-3.5 py-2 text-[14px] text-foreground shadow-md">
                        <Maximize2 size={15} strokeWidth={1.9} aria-hidden />
                        <Trans>Open</Trans>
                      </span>
                    </button>
                  ) : null}
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <p className="min-w-0 truncate text-[13.5px] text-muted-foreground" dir="auto">
                    {t`${active.name}'s screen`}
                  </p>
                  {!isMemberChat && <ComputerStorageButton botId={active.id} />}
                </div>
                {computer?.state === "running" && computer.activeLimitAt ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    <Trans>At the runtime limit, pausing may stop background tasks.</Trans>
                  </p>
                ) : null}
                {saveFailure ? <WorkspaceSaveStatus computer={computer} /> : null}
                {saveFailure ||
                computer?.state === "suspended" ||
                computerStateRequiresRecovery(computer?.state) ? (
                  <div className="mt-3">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-expanded={savedFilesBotId === active.id}
                      onClick={() =>
                        setSavedFilesBotId(savedFilesBotId === active.id ? null : active.id)
                      }
                    >
                      {saveFailure ? <Trans>View files</Trans> : <Trans>Files</Trans>}
                    </Button>
                    {savedFilesBotId === active.id ? (
                      <div className="mt-2 h-64 overflow-hidden rounded-md border border-border">
                        <FilesApp
                          key={`${active.id}:${saveFailure ? "live" : "saved"}`}
                          botId={active.id}
                          canUpload={false}
                          savedOnly={!saveFailure}
                          visible
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <RoutineListHeader
                  onCreate={() => {
                    resetRoutineEditor(null);
                    setPanel("routine");
                  }}
                />
                {activeRoutines.map((routine) => {
                  const routineRunning =
                    snapshot?.run?.routineId === routine.id && isActive(snapshot.run.status);
                  return (
                    <RoutineListRow
                      key={routine.id}
                      routine={routine}
                      running={routineRunning}
                      onOpen={() => {
                        resetRoutineEditor(routine);
                        setPanel("routine");
                      }}
                      onStop={() => void stopRun()}
                    />
                  );
                })}
              </div>
            ) : null}
            {panel === "group-settings" && activeGroup ? (
              <GroupSettings
                key={activeGroup.id}
                group={activeGroup}
                bots={bots.filter((bot) => bot.chatAccess?.kind !== "member")}
                covered={computerOpen}
                onClose={() => setPanel(null)}
                onSave={async (input) => {
                  if (!saveGroupSettings) throw new Error("GROUP_SETTINGS_UNAVAILABLE");
                  const updated = await saveGroupSettings.save(input);
                  saveGroupSettings.publish(updated);
                }}
                onRemove={async () => {
                  await rpc.groups.remove({ groupId: activeGroup.id });
                  releaseDeletedPendingGroup(activeGroup.id);
                  const remainingGroups = groups.filter((group) => group.id !== activeGroup.id);
                  setGroups(remainingGroups);
                  setPanel(null);
                  navigate(firstThreadRoute(bots, remainingGroups), { replace: true });
                  await refreshBots().catch(() => undefined);
                }}
              />
            ) : null}
            {panel === "create" && botCreationEditor ? (
              <CreateBotForm
                key={creationScope.scopeKey}
                team={bootstrapMe?.canCreateTeamBots}
                creation={botCreationEditor.creation}
                onCreated={publishCreatedBot}
                onOpen={openCreatedBot}
                onConnectEmail={() => openSettings("integrations")}
                packageImport={
                  creationSpaceId
                    ? {
                        spaceId: creationSpaceId,
                        isCurrent: botCreationEditor.isCurrent,
                        onImported: () => {
                          void refreshBots().catch(() => undefined);
                        },
                        onOpen: (botId) => {
                          if (!botCreationEditor.isCurrent()) return;
                          navigate(`/app/${botId}`);
                          setPanel(null);
                        },
                        onConnections: () => openSettings("integrations"),
                      }
                    : undefined
                }
                onCancel={() => setPanel(null)}
              />
            ) : null}
            {panel === "routine" && active ? (
              <RoutineEditor
                draft={routineDraft}
                onChange={(draft) => {
                  if (!routineSavePending.current) setRoutineDraft(draft);
                }}
                editing={editingRoutine}
                liveTiming={liveEditingRoutine}
                timezone={
                  liveEditingRoutine?.timezone ??
                  editingRoutine?.timezone ??
                  bootstrapMe?.timezone ??
                  localTimezone()
                }
                webhook={{
                  path:
                    typeof window !== "undefined"
                      ? `${window.location.origin}/api/v1/bots/${active.id}/webhook`
                      : `/api/v1/bots/${active.id}/webhook`,
                  secret: routineWebhookSecret,
                  configured: active.webhookConfigured || Boolean(routineWebhookSecret),
                }}
                githubPath={
                  typeof window !== "undefined"
                    ? `${window.location.origin}/api/v1/bots/${active.id}/github`
                    : `/api/v1/bots/${active.id}/github`
                }
                messageProviders={messagingProviders}
                linkedMessagingProviders={linkedMessagingProviders}
                installedSlack={routineSlackStatus}
                onRetrySlack={() => {
                  setRoutineSlackResult(null);
                  setRoutineSlackAttempt((attempt) => attempt + 1);
                }}
                connectionsRevision={connectionsRevision}
                scopeKey={active.id}
                onOpenApplications={() => openSettings("integrations")}
                onAddKey={() => openSettings("models")}
                saving={savingRoutine}
                running={runningRoutine}
                error={
                  routineError && typeof routineError === "object"
                    ? errorText(routineError.saveError, t`Could not save routine`)
                    : routineError
                }
                onBack={() => setPanel("computer")}
                onClose={() => setPanel(null)}
                onEnsureWebhook={async () => {
                  if (!routineSavePending.current) await ensureWebhookSecret(active.id);
                }}
                onSave={async (watchUrl, webhookFilter) => {
                  if (routineSavePending.current) return;
                  const targetBotId = active.id;
                  const targetRoutine = editingRoutine;
                  if (targetRoutine && targetRoutine.botId !== targetBotId) return;
                  const crons = routineDraft.schedules.map(cronFromPreset);
                  if (
                    !routineDraft.schedules.length &&
                    !routineDraft.webhookEnabled &&
                    !routineDraft.githubEnabled &&
                    !routineDraft.messageProvider &&
                    !routineDraft.nativeTriggers.length
                  ) {
                    setRoutineError(
                      t`Add a schedule, application event, webhook, GitHub, or message trigger`,
                    );
                    return;
                  }
                  const saveRequest = ++routineSaveRequest.current;
                  routineSavePending.current = true;
                  setSavingRoutine(true);
                  setRoutineError(null);
                  try {
                    const nativeResult = routineDraft.nativeTriggersDirty
                      ? nativeRoutineTriggerInputs(routineDraft.nativeTriggers)
                      : undefined;
                    if (nativeResult && !nativeResult.success) {
                      setRoutineError(t`Check the application event accounts and fields.`);
                      return;
                    }
                    if (
                      (routineDraft.webhookEnabled || routineDraft.githubEnabled) &&
                      !active.webhookConfigured &&
                      !routineWebhookSecret
                    ) {
                      await ensureWebhookSecret(targetBotId);
                    }
                    const intervalBased =
                      crons.length === 1 && routineDraft.schedules[0]?.freq === "Interval";
                    const timezone =
                      targetRoutine?.timezone ?? bootstrapMe?.timezone ?? localTimezone();
                    const firstRun = routineDraft.startAt;
                    let startAt: string | null | undefined;
                    if (firstRun && crons.length > 0 && !isOneShotRoutineCrons(crons)) {
                      startAt = firstRun.value
                        ? (parseRoutineDateTime(firstRun.value, firstRun.timezone)?.toISOString() ??
                          firstRun.value)
                        : null;
                    }
                    const chosenModel = routineDraft.modelKey
                      ? parseModelOptionKey(routineDraft.modelKey)
                      : null;
                    const modelPatch =
                      !targetRoutine || routineDraft.modelDirty
                        ? {
                            modelProvider: chosenModel?.provider ?? null,
                            modelId: chosenModel?.modelId ?? null,
                            modelCredentialId: chosenModel?.modelCredentialId ?? null,
                            thinkingLevel: (routineDraft.thinkingLevel ||
                              null) as Routine["thinkingLevel"],
                            expectedRevision: chosenModel ? routineDraft.modelRevision : undefined,
                          }
                        : {};
                    let saved: Routine;
                    if (targetRoutine) {
                      const latestRoutine = liveEditingRoutine ?? targetRoutine;
                      const armOneShot =
                        routineNeedsOneShotArm(latestRoutine, crons) &&
                        (routineDraft.activeDirty ? routineDraft.active : routineDraft.runAtDirty);
                      const previousSchedules = routineCronPresets(
                        targetRoutine.crons,
                        targetRoutine.intervalBased,
                      );
                      const scheduleChanged =
                        crons.length !== previousSchedules.length ||
                        previousSchedules.some(
                          (preset, index) => cronFromPreset(preset) !== crons[index],
                        );
                      const intervalChanged =
                        targetRoutine.intervalBased !== undefined &&
                        (previousSchedules.length === 1 &&
                          previousSchedules[0]?.freq === "Interval") !== intervalBased;
                      let runAt: string | undefined;
                      if (armOneShot) {
                        const runTime = routineDraft.runAt;
                        if (!runTime?.value) {
                          setRoutineError(t`Add a run time for this one-shot.`);
                          return;
                        }
                        const parsed = parseRoutineDateTime(runTime.value, runTime.timezone);
                        if (!parsed || parsed.getTime() <= Date.now()) {
                          setRoutineError(t`Run time must be in the future.`);
                          return;
                        }
                        runAt = parsed.toISOString();
                      }
                      saved = await rpc.routines.update({
                        ...(privateGrant && { memberGrant: privateGrant }),
                        routineId: targetRoutine.id,
                        ...modelPatch,
                        ...(nativeResult?.success ? { nativeTriggers: nativeResult.data } : {}),
                        name:
                          routineDraft.name === targetRoutine.name
                            ? undefined
                            : routineDraft.name || t`Routine`,
                        prompt:
                          routineDraft.prompt === targetRoutine.prompt
                            ? undefined
                            : routineDraft.prompt || t`Check in.`,
                        crons: scheduleChanged ? crons : undefined,
                        watchUrl:
                          watchUrl === (targetRoutine.watchUrl ?? null) ? undefined : watchUrl,
                        intervalBased:
                          scheduleChanged || intervalChanged ? intervalBased : undefined,
                        active: armOneShot
                          ? true
                          : routineDraft.activeDirty && routineDraft.active !== latestRoutine.active
                            ? routineDraft.active
                            : undefined,
                        webhookFilter,
                        webhookEnabled:
                          routineDraft.webhookEnabled === targetRoutine.webhookEnabled
                            ? undefined
                            : routineDraft.webhookEnabled,
                        githubEnabled:
                          routineDraft.githubEnabled === targetRoutine.githubEnabled
                            ? undefined
                            : routineDraft.githubEnabled,
                        messageProvider:
                          routineDraft.messageProvider === targetRoutine.messageProvider
                            ? undefined
                            : routineDraft.messageProvider,
                        deliverToMessaging:
                          routineDraft.deliverToMessaging ===
                          Boolean(targetRoutine.deliverToMessaging)
                            ? undefined
                            : routineDraft.deliverToMessaging,
                        startAt,
                        ...(runAt ? { runAt } : {}),
                      });
                    } else {
                      const createInput = {
                        ...(privateGrant && { memberGrant: privateGrant }),
                        botId: targetBotId,
                        ...modelPatch,
                        ...(nativeResult?.success ? { nativeTriggers: nativeResult.data } : {}),
                        name: routineDraft.name || t`Routine`,
                        prompt: routineDraft.prompt || t`Check in.`,
                        crons,
                        watchUrl: watchUrl ?? undefined,
                        intervalBased,
                        timezone,
                        startAt: startAt ?? undefined,
                        active: routineDraft.active,
                        notify: true,
                        deliverToMessaging: routineDraft.deliverToMessaging,
                        webhookEnabled: routineDraft.webhookEnabled,
                        webhookFilter,
                        githubEnabled: routineDraft.githubEnabled,
                        messageProvider: routineDraft.messageProvider,
                      };
                      const { offerMessageId } = routineDraft;
                      saved = offerMessageId
                        ? await rpc.routines.createFromOffer({ ...createInput, offerMessageId })
                        : await rpc.routines.create(createInput);
                    }
                    if (
                      routineSaveRequest.current === saveRequest &&
                      activeBotId.current === targetBotId
                    ) {
                      setEditingRoutine(saved);
                      setRoutineDraft(draftFromRoutine(saved));
                      setRoutines((items) =>
                        items.map((routine) => (routine.id === saved.id ? saved : routine)),
                      );
                    }
                  } catch (error) {
                    if (
                      routineSaveRequest.current !== saveRequest ||
                      activeBotId.current !== targetBotId
                    ) {
                      return;
                    }
                    setRoutineError({ saveError: error });
                    return;
                  } finally {
                    routineSavePending.current = false;
                    setSavingRoutine(false);
                  }
                  if (
                    routineSaveRequest.current !== saveRequest ||
                    activeBotId.current !== targetBotId
                  ) {
                    return;
                  }
                  await refreshThread(targetBotId).catch(() => undefined);
                }}
                onTestRun={async () => {
                  if (routineRunPending.current) return;
                  const targetBotId = active.id;
                  const targetRoutine = editingRoutine;
                  if (!targetRoutine) return;
                  routineRunPending.current = true;
                  setRunningRoutine(true);
                  setRoutineError(null);
                  try {
                    await rpc.routines.testRun({
                      ...(privateGrant && { memberGrant: privateGrant }),
                      routineId: targetRoutine.id,
                    });
                    if (privateGrant && snapshotRef.current?.memberGrant !== privateGrant) return;
                    await refreshThread(targetBotId);
                  } catch (error) {
                    if (
                      activeBotId.current === targetBotId &&
                      snapshotRef.current?.memberGrant === privateGrant
                    ) {
                      setRoutineError(errorText(error, t`Could not run routine`));
                    }
                  } finally {
                    routineRunPending.current = false;
                    setRunningRoutine(false);
                  }
                }}
                onDelete={() => {
                  if (editingRoutine) setDeleteRoutineTarget(editingRoutine);
                }}
              />
            ) : null}
          </div>
        ) : null}
      </ResizableSidePanel>

      <Suspense fallback={null}>
        {contextChat && botMenu ? (
          <BotContextMenu
            bot={contextChat}
            position={botMenu.position}
            onClose={closeBotMenu}
            sections={botSections}
            onTogglePinned={() => {
              setBotMenu(null);
              const item = contextBot
                ? { kind: "bot" as const, chat: contextBot }
                : { kind: "group" as const, chat: contextGroup! };
              void saveChatOrganization(item, { pinned: !contextChat.pinned }).catch(
                reportSidebarError,
              );
            }}
            onToggleUnread={() => {
              const unread = !contextChat.unread;
              setBotMenu(null);
              if (contextBot) {
                const request = unread ? markBotUnread(contextBot.id) : markBotRead(contextBot.id);
                void request.catch(() => undefined);
              } else {
                void setConversationUnread({ groupId: contextGroup!.id }, unread).catch(
                  () => undefined,
                );
              }
            }}
            onMoveToSection={(sectionId) => {
              setBotMenu(null);
              void moveChatToSection(
                contextBot
                  ? { kind: "bot", chat: contextBot }
                  : { kind: "group", chat: contextGroup! },
                sectionId,
              ).catch(reportSidebarError);
            }}
            onCreateSection={() => {
              botMenuAnchor.current = null;
              expandSidebar();
              setQuery("");
              setRenameSectionTarget(null);
              setNewSectionTarget(
                contextBot
                  ? { kind: "bot", chat: contextBot }
                  : { kind: "group", chat: contextGroup! },
              );
              setBotMenu(null);
            }}
            onEdit={() => {
              openChatSettings(contextBot ? { botId: contextBot.id } : { groupId: contextChat.id });
              setBotMenu(null);
            }}
            onDuplicate={() => {
              setBotMenu(null);
              const request = contextBot
                ? rpc.bots.duplicate({ botId: contextBot.id })
                : rpc.groups.duplicate({ groupId: contextGroup!.id });
              void request.then(async (chat) => {
                await refreshBots();
                navigate(contextBot ? `/app/${chat.id}` : `/app/g/${chat.id}`);
              });
            }}
            onClear={() => {
              setClearTarget(
                contextBot
                  ? { kind: "bot", chat: contextBot }
                  : { kind: "group", chat: contextGroup! },
              );
              setBotMenu(null);
            }}
            onArchive={() => {
              setBotMenu(null);
              const request = contextBot
                ? rpc.bots.archive({ botId: contextBot.id })
                : rpc.groups.archive({ groupId: contextGroup!.id });
              void request.then(() => {
                if (contextBot) removePendingRecipient(contextBot.id);
                else releaseDeletedPendingGroup(contextGroup!.id);
                return refreshBots(true);
              });
            }}
            onDelete={() => {
              if (contextBot) setDeleteTarget(contextBot);
              else setDeleteGroupTarget(contextGroup!);
              setBotMenu(null);
            }}
          />
        ) : null}

        {spaceMenu ? (
          <DropdownMenu
            open
            onOpenChange={(open) => {
              if (!open) closeSpaceMenu();
            }}
          >
            {/* Invisible anchor at the pointer position, mirroring the bot menu. */}
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  className="fixed size-0 p-0 opacity-0"
                  style={{ left: spaceMenu.position.x, top: spaceMenu.position.y }}
                />
              }
            />
            <DropdownMenuContent
              aria-label={t`Actions for space`}
              align="start"
              sideOffset={0}
              className="w-[260px] rounded-[14px] border border-border p-1.5 shadow-pop ring-0 [&_[data-slot=dropdown-menu-item]]:h-9 [&_[data-slot=dropdown-menu-item]]:rounded-lg"
            >
              {spaceMenuTarget ? (
                <DropdownMenuItem
                  onClick={() => {
                    setSettingsSpaceId(spaceMenuTarget.id);
                    setSettingsSection("models");
                    setSettingsOpen(true);
                    setSpaceMenu(null);
                  }}
                >
                  <Settings />
                  {t`Settings`}
                </DropdownMenuItem>
              ) : null}
              {spaceMenuTarget?.canRename ? (
                <DropdownMenuItem
                  onClick={() => {
                    setRenameSpaceTarget(spaceMenuTarget);
                    setSpaceMenu(null);
                  }}
                >
                  <Pencil />
                  {t`Rename space`}
                </DropdownMenuItem>
              ) : null}
              {spaceMenuTarget?.canDelete ? (
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => {
                    setDeleteSpaceTarget(spaceMenuTarget);
                    setSpaceMenu(null);
                  }}
                >
                  <Trash2 />
                  {t`Delete space`}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        {deleteTarget ? (
          <DeleteBotDialog
            bot={deleteTarget}
            onCancel={() => setDeleteTarget(null)}
            onConfirm={async (deleteMemories) => {
              await rpc.bots.remove({ botId: deleteTarget.id, deleteMemories });
              removePendingRecipient(deleteTarget.id);
              setDeleteTarget(null);
              setPanel(null);
              await refreshBots(true);
            }}
          />
        ) : null}

        {deleteGroupTarget ? (
          <DeleteItemDialog
            item={deleteGroupTarget}
            noun="group"
            onCancel={() => setDeleteGroupTarget(null)}
            onConfirm={async () => {
              if (deleteGroupTarget.archivedAt) {
                await rpc.groups.removeArchived({
                  groupId: deleteGroupTarget.id,
                  expectedArchivedAt: deleteGroupTarget.archivedAt,
                });
              } else {
                await rpc.groups.remove({ groupId: deleteGroupTarget.id });
              }
              releaseDeletedPendingGroup(deleteGroupTarget.id);
              setDeleteGroupTarget(null);
              setPanel(null);
              await refreshBots(true);
            }}
          />
        ) : null}

        {renameSpaceTarget ? (
          <RenameSpaceDialog
            space={renameSpaceTarget}
            onCancel={() => setRenameSpaceTarget(null)}
            onConfirm={async (name) => {
              const spaceId = renameSpaceTarget.id;
              await commitSpaceRename({
                rename: async () => {
                  await rpc.spaces.rename({ spaceId, name });
                },
                apply: () => {
                  setSpaces((current) =>
                    current.map((space) => (space.id === spaceId ? { ...space, name } : space)),
                  );
                },
                refresh: () => refreshBots(),
              });
              setRenameSpaceTarget(null);
            }}
          />
        ) : null}

        {deleteSpaceTarget ? (
          <DeleteItemDialog
            item={deleteSpaceTarget}
            noun="space"
            description={
              <Trans>Only empty spaces can be deleted. Delete its bots and groups first.</Trans>
            }
            onCancel={() => setDeleteSpaceTarget(null)}
            onConfirm={async () => {
              const targetId = deleteSpaceTarget.id;
              const result = await rpc.spaces.remove({ spaceId: targetId });
              setDeleteSpaceTarget(null);
              setPanel(null);
              const effectiveSpaceId = selectedSpaceId() ?? bootstrapMe?.spaceId;
              if (effectiveSpaceId === targetId) {
                // The auth boundary changed, so reload like a space switch.
                if (selectSpace(result.activeSpaceId)) {
                  window.location.assign("/app");
                  return;
                }
              }
              await refreshBots(true);
            }}
          />
        ) : null}

        {sectionMenu ? (
          <DropdownMenu
            open
            onOpenChange={(open) => {
              if (!open) closeSectionMenu();
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  className="fixed size-0 p-0 opacity-0"
                  style={{ left: sectionMenu.position.x, top: sectionMenu.position.y }}
                />
              }
            />
            <DropdownMenuContent
              finalFocus={false}
              aria-label={t`Actions for ${sectionMenu.section.name}`}
              align="start"
              sideOffset={0}
              className="w-[220px]"
            >
              <DropdownMenuItem
                onClick={() => {
                  sectionMenuAnchor.current = null;
                  setRenameSectionTarget({
                    section: sectionMenu.section,
                    spaceId: sectionMenu.spaceId,
                  });
                  setSectionMenu(null);
                }}
              >
                <Pencil />
                {t`Rename section`}
              </DropdownMenuItem>
              {sectionsForSpace(sectionMenu.spaceId).findIndex(
                (section) => section.id === sectionMenu.section.id,
              ) > 0 ? (
                <DropdownMenuItem
                  onClick={() => {
                    const target = sectionMenu;
                    setSectionMenu(null);
                    void stepSection(target.section.id, target.spaceId, -1).catch(
                      reportSidebarError,
                    );
                  }}
                >
                  <ArrowUp />
                  {t`Move up`}
                </DropdownMenuItem>
              ) : null}
              {sectionsForSpace(sectionMenu.spaceId).findIndex(
                (section) => section.id === sectionMenu.section.id,
              ) <
              sectionsForSpace(sectionMenu.spaceId).length - 1 ? (
                <DropdownMenuItem
                  onClick={() => {
                    const target = sectionMenu;
                    setSectionMenu(null);
                    void stepSection(target.section.id, target.spaceId, 1).catch(
                      reportSidebarError,
                    );
                  }}
                >
                  <ArrowDown />
                  {t`Move down`}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                className="text-destructive"
                onClick={() => {
                  const target = sectionMenu;
                  setSectionMenu(null);
                  void removeSection(target.section, target.spaceId).catch(reportSidebarError);
                }}
              >
                <Trash2 />
                {t`Delete section`}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        <CommandPalette
          open={commandPaletteOpen}
          onOpenChange={setCommandPaletteOpen}
          bots={bots}
          onSelectBot={(id) => {
            setMobileSidebarOpen(false);
            navigate(`/app/${id}`);
          }}
        />

        {newSpaceOpen ? (
          <NewSpaceDialog
            onCancel={() => setNewSpaceOpen(false)}
            onConfirm={async (name) => {
              const space = await rpc.spaces.create({ name });
              if (!selectSpace(space.id)) {
                setNewSpaceOpen(false);
                await refreshBots();
                return;
              }
              window.location.assign("/onboarding");
            }}
          />
        ) : null}

        {clearTarget ? (
          <ClearConversationDialog
            bot={clearTarget.chat}
            onCancel={() => setClearTarget(null)}
            onConfirm={async () => {
              const actor = groupSettingsActor.current;
              const spaceId = selectedSpaceId() ?? actor.spaceId;
              const epoch = historyEpoch.current;
              const owner = clearReceiptOwnerKey();
              const requestSnapshot = snapshotRef.current;
              const expectedThreadId = clearTarget.chat.threadId;
              const scope = JSON.stringify([actor.userId, spaceId, expectedThreadId]);
              setPendingMemoryCleanupClears((current) => new Set(current).add(scope));
              try {
                const cleared = await rpc.threads.clear(
                  clearTarget.kind === "bot"
                    ? { botId: clearTarget.chat.id }
                    : { groupId: clearTarget.chat.id },
                );
                const receiptThreadId = cleared.threadId ?? expectedThreadId;
                const activeTarget =
                  clearTarget.kind === "bot"
                    ? activeBotId.current === clearTarget.chat.id
                    : activeGroupId.current === clearTarget.chat.id;
                const sameOwner = owner === clearReceiptOwnerKey();
                if (sameOwner && actor.userId && spaceId && clearTarget.kind === "bot") {
                  resetHoldingTimelineForBot(
                    actor.userId,
                    spaceId,
                    clearTarget.chat.id,
                    cleared.clearEventSeq,
                  );
                }
                if (
                  sameOwner &&
                  clearTarget.kind === "bot" &&
                  botTranscriptCache.current?.owner === owner
                ) {
                  const { threads } = botTranscriptCache.current;
                  const target = `bot:${clearTarget.chat.id}`;
                  // A legacy receipt cannot tell us which rows survived a concurrent send.
                  if (cleared.clearEventSeq === undefined && threads.has(target))
                    threads.set(target, { invalidated: true });
                  else threads.delete(target);
                }
                if (sameOwner) rememberTerminalRunIds(cleared.cancelledRunIds ?? []);
                const matches = (snapshot: ThreadSnapshot) =>
                  snapshot.threadId === receiptThreadId &&
                  (clearTarget.kind === "bot"
                    ? snapshot.botId === clearTarget.chat.id
                    : snapshot.groupId === clearTarget.chat.id);
                if (sameOwner && cleared.clearEventSeq !== undefined) {
                  const key = JSON.stringify([owner, receiptThreadId]);
                  const before = pendingClearReceipts.current.get(key);
                  const incoming = {
                    ...(clearTarget.kind === "bot"
                      ? { botId: clearTarget.chat.id }
                      : { groupId: clearTarget.chat.id }),
                    receipt: {
                      ...cleared,
                      clearEventSeq: cleared.clearEventSeq,
                    },
                  };
                  const latest =
                    before && before.receipt.clearEventSeq > cleared.clearEventSeq
                      ? before
                      : incoming;
                  const other = latest === before ? incoming : before;
                  pendingClearReceipts.current.set(key, {
                    ...latest,
                    receipt: {
                      ...observeMemoryCleanup(
                        latest.receipt,
                        other?.receipt ?? {},
                        other?.receipt.memoryCleanupCursor ?? other?.receipt.clearEventSeq ?? -1,
                      ),
                      cancelledRunIds: [
                        ...new Set([
                          ...(latest.receipt.cancelledRunIds ?? []),
                          ...(other?.receipt.cancelledRunIds ?? []),
                        ]),
                      ],
                    },
                  });
                  if (activeTarget && snapshotRef.current && matches(snapshotRef.current))
                    commitSnapshot(snapshotRef.current);
                }
                if (
                  sameOwner &&
                  activeTarget &&
                  epoch === historyEpoch.current &&
                  snapshotRef.current &&
                  matches(snapshotRef.current) &&
                  cleared.clearEventSeq === undefined &&
                  !hasNewThreadWork(snapshotRef.current, requestSnapshot)
                ) {
                  clearHistoryWindow();
                  updateSnapshot((current) =>
                    current && matches(current)
                      ? { ...current, messages: [], olderCursor: null, run: null }
                      : current,
                  );
                }
                if (
                  sameOwner &&
                  activeTarget &&
                  epoch === historyEpoch.current &&
                  snapshotRef.current &&
                  matches(snapshotRef.current) &&
                  cleared.clearEventSeq === undefined &&
                  hasNewThreadWork(snapshotRef.current, requestSnapshot)
                ) {
                  void (
                    clearTarget.kind === "bot"
                      ? refreshThreadRef.current(clearTarget.chat.id)
                      : refreshGroupThreadRef.current(clearTarget.chat.id)
                  ).catch(() => undefined);
                }
                if (sameOwner) {
                  const shown = snapshotRef.current;
                  const matchingSnapshot = shown && matches(shown) ? shown : null;
                  const olderReceipt =
                    matchingSnapshot &&
                    cleared.memoryCleanupCursor !== undefined &&
                    cleared.memoryCleanupCursor <
                      (matchingSnapshot.memoryCleanupCursor ?? matchingSnapshot.cursor);
                  const pending = olderReceipt
                    ? matchingSnapshot.memoryCleanupPending
                    : cleared.memoryCleanupPending;
                  const unconfirmed =
                    cleared.memoryCleanupUnconfirmed || matchingSnapshot?.memoryCleanupUnconfirmed;
                  if (unconfirmed || pending) {
                    showMemoryCleanupNotice(
                      JSON.stringify([actor.userId, spaceId, receiptThreadId]),
                      true,
                      !unconfirmed,
                    );
                  }
                  if (activeTarget)
                    updateSnapshot((current) =>
                      current && matches(current)
                        ? observeMemoryCleanup(
                            current,
                            cleared,
                            cleared.memoryCleanupCursor ??
                              current.memoryCleanupCursor ??
                              current.cursor,
                          )
                        : current,
                    );
                }
              } finally {
                setPendingMemoryCleanupClears((current) => {
                  const next = new Set(current);
                  next.delete(scope);
                  return next;
                });
              }
              setClearTarget(null);
              await refreshBots();
            }}
          />
        ) : null}

        {deleteRoutineTarget ? (
          <DeleteItemDialog
            item={deleteRoutineTarget}
            noun="routine"
            onCancel={() => setDeleteRoutineTarget(null)}
            onConfirm={async () => {
              const target = deleteRoutineTarget;
              await rpc.routines.remove({
                ...(privateGrant && { memberGrant: privateGrant }),
                routineId: target.id,
              });
              if (privateGrant && snapshotRef.current?.memberGrant !== privateGrant) return;
              setDeleteRoutineTarget(null);
              setEditingRoutine((current) => (current?.id === target.id ? null : current));
              if (activeBotId.current !== target.botId) return;
              await refreshThread(target.botId);
              if (
                activeBotId.current === target.botId &&
                snapshotRef.current?.memberGrant === privateGrant
              )
                setPanel("computer");
            }}
          />
        ) : null}
      </Suspense>

      <Suspense fallback={null}>
        {settingsOpen ? (
          <SettingsOverlay
            space={settingsSpace}
            spaces={spaces}
            currentSpaceId={settingsCurrentSpaceId}
            currentBotId={activeBotId.current}
            ownerKey={settingsOwnerKey}
            onSpaceChange={setSettingsSpaceId}
            name={userName}
            email={session.data?.user.email}
            timezone={bootstrapMe?.timezone}
            onTimezoneChange={bootstrapMe?.timezone !== undefined ? saveAccountTimezone : undefined}
            initialSection={settingsSection}
            onSectionChange={setSettingsSection}
            isDeploymentOwner={bootstrapMe?.isDeploymentOwner === true}
            billingEnabled={bootstrapMe?.billingEnabled === true}
            sandboxProvider={bootstrapMe?.sandboxProvider}
            onSandboxProviderChange={(sandboxProvider) =>
              setBootstrapMe((prev) => (prev ? { ...prev, sandboxProvider } : prev))
            }
            messagingEnabled={
              messagingSurfaceEnabled ||
              Boolean(slackOutcome) ||
              bootstrapMe?.isDeploymentOwner === true
            }
            slackOutcome={slackOutcome}
            integrationView={integrationView}
            integrationEntry={integrationEntry}
            mcpReviewId={mcpReviewId}
            onConnectionsChanged={connectionsChanged}
            memoryReloadRevision={memoryReloadRevision}
            onMemoryConfigChange={(config) => {
              memoryProviderConfigRevision.current += 1;
              setMemoryProviderConfig(config);
            }}
            onDetachedMemorySaveSettled={() => {
              if (settingsOwner === committedSettingsOwner.current)
                setMemoryReloadRevision((revision) => revision + 1);
            }}
            onVoiceStatusMaybeChanged={refreshSettingsVoiceStatus}
            onClose={() => {
              setSlackOutcome(undefined);
              setSettingsOpen(false);
              setSettingsSection("general");
              void refreshModelConnection().catch(() => undefined);
              void rpc.messaging
                .status()
                .then((status) => {
                  setMessagingSurfaceEnabled(status.enabled);
                  setMessagingProviders(status.providers);
                  setLinkedMessagingProviders(
                    Array.from(
                      new Set((status.identities ?? []).map((identity) => identity.provider)),
                    ),
                  );
                })
                .catch(() => undefined);
            }}
          />
        ) : null}
      </Suspense>

      {booting ? (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-[22px] bg-background/95">
          <div className="text-[19px] font-medium text-foreground">
            <Trans>Booting up {computerBot?.name ?? active?.name}’s computer</Trans>
          </div>
          <div className="h-[5px] w-[min(420px,70%)] overflow-hidden rounded-full bg-accent">
            <div className="h-full w-2/3 rounded-full bg-primary" />
          </div>
        </div>
      ) : computerOpen &&
        computerBot &&
        (!isMemberChat || privatePanelOpen) &&
        (computerBot.chatAccess?.kind !== "member" ||
          (privatePanelOpen && computerBot.id === active?.id)) ? (
        <div className="fixed inset-0 z-30 bg-background">
          <div
            data-testid="computer-viewport"
            className={cn(
              "fixed end-0 top-0 flex flex-col bg-background",
              besideComputer ? "start-96" : "start-0",
            )}
            style={{
              height: computerViewport ? `${computerViewport.height}px` : "100dvh",
              top: computerViewport ? `${computerViewport.offsetTop}px` : undefined,
            }}
          >
            {fullDesktop ? (
              <button
                type="button"
                className="peer absolute top-0 left-1/2 z-40 grid h-3 w-36 -translate-x-1/2 place-items-center rounded-b-xl bg-black/20"
                aria-label={t`Show controls`}
                onClick={() => setImmersive(false)}
              >
                <span className="h-1 w-16 rounded-full bg-white/90" />
              </button>
            ) : null}
            <div
              data-testid="computer-chrome"
              className={cn(
                "flex items-center justify-between gap-1 border-b border-sidebar-border bg-background/95 px-2 py-2 backdrop-blur-xl sm:gap-3 sm:px-4 sm:py-2.5",
                fullDesktop &&
                  "absolute inset-x-0 top-0 z-50 -translate-y-full shadow-xl transition-transform hover:translate-y-0 peer-hover:translate-y-0 has-[:focus-visible]:translate-y-0 has-[[aria-expanded=true]]:translate-y-0 motion-reduce:transition-none",
                !besideComputer && reserveWindowButtons && "ps-24",
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
                {canShowComputerChat ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    title={computerChatLabel}
                    aria-label={computerChatLabel}
                    aria-pressed={besideComputer}
                    className="text-fg2 aria-pressed:bg-accent aria-pressed:text-foreground"
                    onClick={() => {
                      setImmersive(false);
                      setShowComputerChat(!besideComputer);
                    }}
                  >
                    <MessageSquare className="size-4" />
                  </Button>
                ) : null}
                <BotAvatar
                  color={computerBot.color}
                  identity={computerBot.id}
                  size={28}
                  status={computerBot.status}
                />
                {recordingSkill ? (
                  <TeachRecordingChrome
                    recording={recordingSkill}
                    botId={computerBot.id}
                    busy={teachBusy}
                    onStop={stopTeaching}
                    onInputError={handleTeachingInputError}
                    variant="overlay"
                  />
                ) : (
                  <span
                    className="hidden truncate text-[15.5px] font-medium text-foreground sm:block"
                    dir="auto"
                  >
                    {computerLabel(computer?.mode, computerBot.name)}
                  </span>
                )}
                {!recordingSkill && hasControl ? (
                  computer?.takeoverRequested ? (
                    <span className="truncate rounded-full bg-warning/15 px-2 py-1 text-[13px] text-warning">
                      <Trans context="computer takeover">Needs you</Trans>
                    </span>
                  ) : (
                    <span className="truncate rounded-full bg-success/15 px-2 py-1 text-[13px] text-success">
                      <Trans>You have control</Trans>
                    </span>
                  )
                ) : !recordingSkill ? (
                  <span className="text-[13px] text-muted-foreground">
                    <Trans>Watching</Trans>
                  </span>
                ) : null}
              </div>
              <div
                key={privateGrant ?? computerBot.id}
                className="flex items-center gap-0.5 sm:gap-2"
              >
                {desktopMode ? (
                  <>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Show desktop`}
                      title={t`Show desktop`}
                      onClick={() => workspace.current?.show("home")}
                    >
                      <House />
                    </Button>
                    <Popover>
                      <PopoverTrigger
                        className="hidden size-8 place-items-center rounded-lg hover:bg-accent sm:grid"
                        aria-label={t`Keyboard shortcuts`}
                        title={t`Keyboard shortcuts`}
                      >
                        <Keyboard size={17} />
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-64 text-sm">
                        <Trans>
                          Click the remote screen first. Paste text with Ctrl+V or ⌘V. Your browser
                          may intercept other shortcuts.
                        </Trans>
                      </PopoverContent>
                    </Popover>
                  </>
                ) : !recordingSkill && !hasControl ? (
                  <>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Terminal`}
                      title={t`Terminal`}
                      onClick={() => workspace.current?.show("terminal")}
                    >
                      <SquareTerminal />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Files`}
                      title={t`Files`}
                      onClick={() => workspace.current?.show("files")}
                    >
                      <Folder />
                    </Button>
                  </>
                ) : null}
                {composerRunning ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t`Stop`}
                    data-testid="computer-overlay-stop"
                    onClick={() => void stopRun()}
                    disabled={sending}
                  >
                    <Trans>Stop</Trans>
                  </Button>
                ) : null}
                {recordingSkill ? (
                  <TeachStopButton busy={teachBusy} onStop={stopTeaching} />
                ) : hasControl ? (
                  <ComputerReleaseActions
                    takeoverRequested={Boolean(computer?.takeoverRequested)}
                    onRelease={releaseComputer}
                  />
                ) : computer?.state === "running" &&
                  !computerTakeoverBlocked(computer, snapshot?.run?.status) ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={takingComputerControl}
                    onClick={() => void takeComputerControl(computerBot.id)}
                  >
                    <Trans>Take control</Trans>
                  </Button>
                ) : null}
                {computerBot && !recordingSkill ? (
                  <TeachComputerOverlayControl
                    botId={computerBot.id}
                    computer={computer}
                    busy={teachBusy}
                    onRefresh={refreshActiveTeaching}
                  >
                    {(teachItem) => (
                      <ComputerMaintenanceActions
                        botId={computerBot.id}
                        computer={computer}
                        memberGrant={privateGrant}
                        onChanging={invalidateComputerBoot}
                        onChanged={async () => {
                          if (privateGrant) recheckComputerStatus.current?.(computerBot.id);
                          else await refreshComputerFor(computerBot.id);
                        }}
                      >
                        {desktopMode ? (
                          <DropdownMenuItem onClick={() => setImmersive(!immersive)}>
                            {fullDesktop ? (
                              <Trans>Exit full screen</Trans>
                            ) : (
                              <Trans>Full screen</Trans>
                            )}
                          </DropdownMenuItem>
                        ) : null}
                        {teachItem}
                      </ComputerMaintenanceActions>
                    )}
                  </TeachComputerOverlayControl>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t`Close computer`}
                  onClick={() => setComputerOpen(false)}
                >
                  <X size={16} strokeWidth={1.8} />
                </Button>
              </div>
            </div>
            {sendError ? (
              <div
                role="alert"
                className="border-b border-destructive/40 bg-destructive/10 px-[18px] py-2 text-[13px] text-destructive"
              >
                {sendError}
              </div>
            ) : null}
            <div className="relative min-h-0 flex-1 bg-background">
              <ComputerWorkspace
                ref={workspace}
                key={privateGrant ?? computerBot.id}
                botId={computerBot.id}
                computer={computer}
                hasControl={hasControl}
                controlReady={
                  screenPresented && !computerScreenError && isControlScreen(embeddedScreenUrl)
                }
                dock={!recordingSkill}
                onTakeControl={
                  computer?.state === "running" &&
                  !hasControl &&
                  !computerTakeoverBlocked(computer, snapshot?.run?.status)
                    ? () => takeComputerControl(computerBot.id)
                    : undefined
                }
              >
                {capPaused ? (
                  <div className="grid h-full place-items-center text-center text-sm">
                    <ComputerActiveLimit
                      computer={computer}
                      onContinue={() => void openComputer(computerBot.id)}
                    />
                  </div>
                ) : savingWorkspace ? (
                  <div className="grid h-full place-items-center text-center text-sm text-muted-foreground">
                    <WorkspaceSaveStatus computer={computer} />
                  </div>
                ) : computer?.kind === "desktop" ? (
                  <DesktopKindEmptyState className="grid h-full place-items-center px-8 text-center text-sm text-muted-foreground/80" />
                ) : computer?.state === "running" &&
                  screenPresented &&
                  embeddedScreenUrl &&
                  !computerScreenError ? (
                  <>
                    <iframe
                      title={t`Bot screen`}
                      src={embeddedScreenUrl}
                      sandbox={screenIframeSandbox(embeddedScreenUrl)}
                      className="h-full w-full border-0 bg-black"
                      allow="clipboard-read; clipboard-write; fullscreen"
                      style={{
                        pointerEvents: recordingSkill || !hasControl ? "none" : "auto",
                      }}
                    />
                    {computerBot ? (
                      <TeachCaptureOverlay
                        botId={computerBot.id}
                        skill={recordingSkill}
                        enabled={Boolean(recordingSkill)}
                        onInputError={handleTeachingInputError}
                        screenWidth={computer?.screenWidth}
                        screenHeight={computer?.screenHeight}
                      />
                    ) : null}
                  </>
                ) : (
                  <div className="grid h-full place-items-center text-sm text-muted-foreground/80">
                    {computerScreenError ??
                      computerPlaceholder(
                        computer?.state,
                        booting,
                        computerLabel(computer?.mode, computerBot.name),
                      )}
                  </div>
                )}
              </ComputerWorkspace>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );

  return (
    <MemberToolGrant.Provider value={privateGrant}>
      <PagesProvider value={pages}>{shell}</PagesProvider>
    </MemberToolGrant.Provider>
  );
}

function privatePageSearch(params: URLSearchParams): string {
  const page = params.get(PAGE_PARAM);
  return page ? `?${new URLSearchParams({ [PAGE_PARAM]: page })}` : "";
}

function reorderableBotIds(bots: readonly Bot[]) {
  return bots.filter((bot) => bot.chatAccess?.kind !== "member").map((bot) => bot.id);
}

function hasThreadRoute(
  bots: readonly Pick<Bot, "id">[],
  groups: readonly Pick<Group, "id">[],
  botId: string | undefined,
  groupId: string | undefined,
): boolean {
  return groupId
    ? groups.some((group) => group.id === groupId)
    : bots.some((bot) => bot.id === botId);
}

function firstThreadRoute(
  bots: readonly Pick<Bot, "id">[],
  groups: readonly Pick<Group, "id">[],
): string {
  if (bots[0]) return `/app/${bots[0].id}`;
  if (groups[0]) return `/app/g/${groups[0].id}`;
  return "/app";
}

function applyThreadEvent(
  event: ProductEvent,
  commitSnapshot: (next: ThreadSnapshot | null) => void,
  commitComputer: (next: ComputerStatus | null) => void,
  snapshotRef: MutableRefObject<ThreadSnapshot | null>,
  computerRef: MutableRefObject<ComputerStatus | null>,
) {
  publishComputerCommand(event);
  if (isThreadSnapshotEvent(event)) {
    const next = reduceThreadSnapshot(snapshotRef.current, event);
    const blocks = event.payload.blocks;
    const answeredApproval =
      event.type === "thread.message.updated" &&
      Array.isArray(blocks) &&
      blocks.some((block) => isApprovalAskBlock(block) && block.status === "answered");
    const invalidateRun =
      event.runId &&
      (isRunTerminalEvent(event) || event.type === "run.started" || answeredApproval);
    commitSnapshot(
      next && (invalidateRun || event.type === "thread.cleared")
        ? {
            ...next,
            answerableApprovalMessageIds:
              event.type === "thread.cleared"
                ? []
                : next.answerableApprovalMessageIds?.filter((id) =>
                    next.messages.some(
                      (message) => message.id === id && message.runId !== event.runId,
                    ),
                  ),
          }
        : next,
    );
  }
  if (isComputerStatusEvent(event)) {
    const next = reduceComputerStatus(computerRef.current, event);
    commitComputer(next);
  }
}

function DesktopKindEmptyState({ className }: { className?: string }) {
  return (
    <div className={className}>
      <Trans>
        This bot runs on this computer, not a Linux desktop. Shell and files use your home folder.
      </Trans>
    </div>
  );
}

function computerPlaceholder(
  state: ComputerStatus["state"] | undefined,
  booting: boolean,
  label: string,
) {
  if (state === "quarantined") return t`Computer status unconfirmed`;
  if (state === "needs_recovery") return t`Computer needs recovery`;
  if (state === "stopping") return t`Saving or stopping computer…`;
  if (state === "booting" || booting) return t`Booting live desktop…`;
  if (state === "running") return label;
  if (state === "suspended") return t`Computer is asleep. Open it to wake.`;
  if (state === "error") return t`Computer failed to boot`;
  return t`Computer is stopped`;
}

function computerLabel(mode: ComputerStatus["mode"] | undefined, botName: string) {
  return mode === "dedicated" ? t`${botName}’s computer` : t`Team Computer`;
}

function newClientNonce(): string {
  return newClientId();
}
