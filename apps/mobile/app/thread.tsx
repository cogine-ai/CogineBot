import type { MenuAction } from "@expo/ui/community/menu";
import { useDelegatedApprovals } from "@rakazo/chat-ui/delegated-approvals";
import { useReplyChain } from "@rakazo/chat-ui/reply-chain";
import type {
  AgentSkillCatalogEntry,
  Connection,
  ConnectionCatalogItem,
  DelegatedApproval,
  ImageHandling,
  ImageInputStatus,
  MessageReaction,
  ReadAloudEffective,
  Routine,
  ThreadMessagePage,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import {
  AgentSkillCatalogEntrySchema,
  ATTACHMENT_MAX_COUNT,
  DelegatedApprovalAction,
  IMAGE_INPUT_PREVIEW_DELAY_MS,
  imageInputRouteKey,
  isOwnThreadMessage,
} from "@rakazo/contracts";
import type {
  AnnouncementEvent,
  ComposerMention,
  SlashActionId,
  SubagentSelection,
  ThreadItem,
} from "@rakazo/core";
import {
  abortableDelay,
  answerableAskMessageIds,
  appendNewerThreadPage,
  applyThreadClearReceipt,
  attachmentLabels,
  attachmentsForThread,
  buildComposerMentionOptions,
  findSubagent,
  formatMessageTime,
  forwardProbeAfterPage,
  groupVoiceChats,
  hasNewThreadWork,
  isPeerReceiptBlocks,
  isRunTerminalEvent,
  isToolAction,
  latestBotTextMessageId,
  leaveThreadWindow,
  messageAttachmentLabels,
  newestPageCards,
  observeMemoryCleanup,
  openThreadWindow,
  pageReply,
  plainTextFromMarkdown,
  projectMessageReactions,
  reconcileThreadScrollState,
  reconcileWebsiteLoginAnswer,
  replyAttachment,
  replyableSubagent,
  resolveComposerSendPlan,
  resolvePersonaColorDef,
  selectBotSkills,
  selectRunStatus,
  shouldResetHistoryAfterClear,
  subagentReplyIssue,
  threadClearCancelledRunIds,
  threadWindowMessages,
  timeSeparatorIds,
  toolActivityLabels,
  USAGE_COMMAND,
  userVisibleMessages,
  withLiveStreamingProgress,
  withoutLegacyPageCardFallbacks,
} from "@rakazo/core";
import {
  useFocusEffect,
  useIsFocused,
  useLocalSearchParams,
  useNavigation,
  useRouter,
} from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ListRenderItemInfo, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AttachmentLabel } from "../components/attachment-label";
import { BotAvatar } from "../components/bot-avatar";
import { ComposerReplyPreview } from "../components/composer-reply-preview";
import type { DocumentArtifactPreviewTarget } from "../components/document-artifact-preview";
import { DocumentArtifactPreview } from "../components/document-artifact-preview";
import { FailedSendBubble } from "../components/failed-send-bubble";
import { GlassSurface } from "../components/glass-surface";
import { ImageInputChoice } from "../components/image-input-choice";
import { NativeActionButton } from "../components/native-action-button";
import { NativeSymbol } from "../components/native-symbol";
import { PagePreviewViewport, usePagePreviewViewport } from "../components/pages/page-card";
import { ReplyDismissButton } from "../components/reply-dismiss-button";
import { ThreadErrorNotices } from "../components/run-error-notice";
import { SelectTextSheet } from "../components/select-text-sheet";
import { trailingHeaderOptions } from "../components/sheet-header";
import type { MessageRowActions } from "../components/thread/MessageRow";
import { MessageRow } from "../components/thread/MessageRow";
import { memberName, speakerColorFor } from "../components/thread/message-speaker";
import { QuoteSheet } from "../components/thread/QuoteSheet";
import type { ThreadComposerHandle } from "../components/thread-composer";
import { ThreadComposer } from "../components/thread-composer";
import { TimeSeparator } from "../components/time-separator";
import { VoiceChatCard } from "../components/VoiceChatCard";
import { WorkingIndicator } from "../components/WorkingIndicator";
import { WorkProgress } from "../components/work-progress";
import type {
  MobileBot,
  MobileGroup,
  MobileMe,
  MobileMessage,
  MobileMessagePage,
  MobileSnapshot,
} from "../lib/api";
import {
  applyMobileThreadEvent,
  blockText,
  currentApiBase,
  currentApiBaseGeneration,
  currentSpaceSelectionGeneration,
  isSpaceSelectionPending,
  loadSessionToken,
  mergeMobileSnapshot,
  messagingProviderLabel,
  mobileThreadRefreshResult,
  prependMobileMessagePage,
  protectMobileMessagePage,
  rpc,
  selectedSpaceId,
  selectSpace,
  subscribeSpaceSelectionPending,
  subscribeThread,
} from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import type { MobileArtifactTarget } from "../lib/artifact-open";
import { nextAutoSpeakAction } from "../lib/auto-speak";
import { confirmDeleteBot, restoreArchivedBot } from "../lib/bot-lifecycle";
import { retainUnchangedBotRoster } from "../lib/bot-roster";
import { findSwitchTarget, ringOnArrival, takeRingOnArrival } from "../lib/bot-switch";
import { insertMobileBotExample, readMobileBotExample } from "../lib/bot-template-examples";
import {
  getSnapshot as getCallSnapshot,
  setCallProviderTranscribe,
  startCall,
  useCallSession,
} from "../lib/call-session";
import { newClientNonce } from "../lib/client-nonce";
import { transparentColor } from "../lib/color";
import { loadDeviceVoiceEnabled } from "../lib/device-voice";
import { available as dictationAvailable } from "../lib/dictation";
import { cancelFocusPrompt, focusPromptThreadActive } from "../lib/focus-prompt";
import { dateLocaleForUi, t, useI18n } from "../lib/i18n";
import { ImagePreviewContext } from "../lib/image-preview";
import { integrationsCacheScope, isIntegrationsScopeCurrent } from "../lib/integrations-cache";
import { KeyboardScrollBack } from "../lib/keyboard-scroll-back";
import { saveLastBotId } from "../lib/last-bot";
import {
  dismissThreadNotifications,
  resumeLiveNotifications,
  setOpenNotificationThread,
} from "../lib/live-notifications";
import {
  applyLocalChoiceDismissals,
  hasVisibleMessagePresentation,
} from "../lib/message-presentation";
import type { MobileScope } from "../lib/mobile-scope";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "../lib/mobile-scope";
import { native, useMobileTokens, useResolvedAppearance, useThemedStyles } from "../lib/native";
import { iosAtLeast } from "../lib/native-controls";
import {
  threadRouteSpaceOnFocus,
  threadSpaceRequest,
  threadSpaceSwitchResult,
} from "../lib/notification-open";
import { useChatOnScreen } from "../lib/page-card-detail";
import { notifyPageSave, pageScopeKey, subscribePageScope, takePageReply } from "../lib/pages";
import type { PickedAttachment, PickResult, PickSkip } from "../lib/pick-attachments";
import { pickDocuments, pickFromLibrary, takePhoto } from "../lib/pick-attachments";
import { threadRefreshDelayMs } from "../lib/refresh";
import type { RejectedDraftCapture, RejectedDraftScope } from "../lib/rejected-session-draft";
import {
  registerRejectedSessionDraftCapture,
  rejectedSessionDraftRevision,
  restoreRejectedSessionDraft,
  subscribeRejectedSessionDraft,
} from "../lib/rejected-session-draft";
import {
  getCachedResponseStreamingEnabled,
  subscribeResponseStreaming,
} from "../lib/response-streaming";
import type { SavedChatsScope } from "../lib/saved-chats";
import {
  liveSavedChatsScope,
  loadSavedInbox,
  readSavedThread,
  savedChatsScope,
  savedChatTarget,
  writeSavedThread,
} from "../lib/saved-chats";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  loadVerifiedIntegrationsScope,
  subscribeSessionGeneration,
} from "../lib/session";
import { spaceRequestContext } from "../lib/space-request-context";
import { threadDrafts } from "../lib/thread-drafts";
import type { SendAttempt } from "../lib/thread-feedback";
import { confirmEchoes, subscribeDelivered, useThreadFeedback } from "../lib/thread-feedback";
import { ThreadJumpAnchor } from "../lib/thread-jump";
import type { ThreadScrollAction, ThreadScrollState } from "../lib/thread-scroll";
import { ThreadScrollBehavior } from "../lib/thread-scroll";
import { reconcileVisibleThreadSnapshot } from "../lib/thread-snapshot";
import { useToolActivity } from "../lib/tool-activity-preference";
import { prepareUnsentSends } from "../lib/unsent-sends";
import { useGroupReplyTimes } from "../lib/use-group-reply-times";
import { useMessageSpeechAvailable } from "../lib/use-message-speech";
import { useReplyAnnouncements } from "../lib/use-reply-announcements";
import { errorText } from "../lib/user-error";
import { speakQueue, speakText, voicePlaybackRevision } from "../lib/voice";
import {
  loadCallCallerName,
  probeProviderTranscribe,
  resolveVoiceCallPlan,
} from "../lib/voice-call-entry";
import { threadPeerReplies } from "../lib/work-progress";

type PendingAttachment = PickedAttachment & { threadKey: string };

function formatAttachmentSkip(item: PickSkip): string {
  const name = item.name === "camera" ? t("Camera") : item.name;
  if (item.reason === "permission denied") return t("{name} (permission denied)", { name });
  if (item.reason === "over 10 MiB") return t("{name} (over 10 MiB)", { name });
  if (item.reason === "unsupported type") return t("{name} (unsupported type)", { name });
  const maxMatch = /^max (\d+) attachments$/.exec(item.reason);
  if (maxMatch) {
    return t("{name} (max {count} attachments)", { name, count: maxMatch[1] ?? "" });
  }
  return `${name} (${item.reason})`;
}

function isWorkingStatus(status: string | undefined): boolean {
  return (
    status === "queued" ||
    status === "leased" ||
    status === "running" ||
    status === "waiting_input" ||
    status === "waiting_takeover" ||
    status === "waiting_limit"
  );
}

const ATTACHMENT_PLACEHOLDER_LINE = /^\[(?:image|file|chart): .*\]$/;

function speakableMessageText(message: MobileMessage): string {
  return blockText(message)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !ATTACHMENT_PLACEHOLDER_LINE.test(line))
    .join("\n");
}

export default function ThreadRoute() {
  const mobileOwnerKey = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const mobileOwner = useMemo(captureMobileScope, [mobileOwnerKey]);
  const selectionPending = useSyncExternalStore(
    subscribeSpaceSelectionPending,
    isSpaceSelectionPending,
    isSpaceSelectionPending,
  );
  const generation = useSyncExternalStore(subscribeSessionGeneration, currentSessionGeneration);
  const ready = useSyncExternalStore(subscribeSessionGeneration, currentReadySessionGeneration);
  const [owner, setOwner] = useState<{
    key: string;
    userId: string;
    generation: number;
    apiBase: string;
    apiGeneration: number;
  } | null>(null);
  useEffect(() => {
    if (generation !== ready) return;
    const apiBase = mobileOwner.apiBase;
    const apiGeneration = mobileOwner.apiGeneration;
    let cancelled = false;
    let notified = false;
    let timer: ReturnType<typeof setTimeout>;
    const verify = () =>
      void loadVerifiedIntegrationsScope()
        .then((saved) => (saved?.apiBase === apiBase ? saved : integrationsCacheScope()))
        .then((scope) => {
          if (
            !cancelled &&
            scope &&
            generation === currentSessionGeneration() &&
            apiBase === currentApiBase() &&
            apiGeneration === currentApiBaseGeneration()
          )
            setOwner({
              key: JSON.stringify([apiBase, scope.userId]),
              userId: scope.userId,
              generation,
              apiBase,
              apiGeneration,
            });
        })
        .catch((error) => {
          if (!cancelled && !notified) Alert.alert(t("Could not continue"), errorText(error));
          notified = true;
          if (!cancelled) timer = setTimeout(verify, 5_000);
        });
    verify();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [generation, ready, mobileOwner.apiBase, mobileOwner.apiGeneration]);
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const router = useRouter();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const { spaceId, botId, readOnly } = useLocalSearchParams<{
    spaceId?: string | string[];
    botId?: string;
    readOnly?: string;
  }>();
  const [activeSpaceId, setActiveSpaceId] = useState<string | null>(() => selectedSpaceId());
  const [implicitProfileSpace, setImplicitProfileSpace] = useState(() => selectedSpaceId());
  const [defaultProfileProof, setDefaultProfileProof] = useState<{
    scope: MobileScope;
    botId: string;
    readOnly: boolean;
    spaceId: string;
  } | null>(null);
  const [switchFailed, setSwitchFailed] = useState(false);
  const [appliedFocus, setAppliedFocus] = useState(focused);
  // Before paint, so a stacked route cannot render its thread against a space
  // a newer notification selected.
  const focusSync = threadRouteSpaceOnFocus({
    focused,
    appliedFocus,
    activeSpaceId,
    liveSpaceId: selectedSpaceId(),
    switchFailed,
  });
  if (focusSync.appliedFocus !== appliedFocus) setAppliedFocus(focusSync.appliedFocus);
  if (focusSync.activeSpaceId !== activeSpaceId) setActiveSpaceId(focusSync.activeSpaceId);
  if (focusSync.switchFailed !== switchFailed) setSwitchFailed(focusSync.switchFailed);
  const request = threadSpaceRequest(spaceId, focusSync.activeSpaceId);
  const profileReady =
    focused &&
    !selectionPending &&
    generation === ready &&
    owner?.generation === generation &&
    owner.apiBase === mobileOwner.apiBase &&
    owner.apiGeneration === mobileOwner.apiGeneration &&
    mobileOwner.sessionGeneration === generation &&
    request.action === "show" &&
    !focusSync.switchFailed &&
    mobileOwner.spaceId === focusSync.activeSpaceId &&
    threadSpaceRequest(spaceId, mobileOwner.spaceId).action === "show" &&
    isMobileScopeCurrent(mobileOwner);
  const hasDefaultProfileProof =
    defaultProfileProof?.scope === mobileOwner &&
    defaultProfileProof.botId === botId &&
    defaultProfileProof.readOnly === (readOnly === "1") &&
    defaultProfileProof.spaceId === implicitProfileSpace;
  const profileScope =
    profileReady &&
    (spaceId !== undefined ||
      (mobileOwner.spaceId ? mobileOwner.spaceId === implicitProfileSpace : hasDefaultProfileProof))
      ? mobileOwner
      : null;

  useEffect(() => {
    if (
      !profileReady ||
      spaceId !== undefined ||
      mobileOwner.spaceId !== null ||
      !botId ||
      hasDefaultProfileProof
    )
      return;
    let cancelled = false;
    const eligible = () =>
      !cancelled &&
      navigation.isFocused() &&
      !isSpaceSelectionPending() &&
      isMobileScopeCurrent(mobileOwner);
    void (async () => {
      try {
        const requestContext = await spaceRequestContext(mobileOwner, eligible);
        if (!eligible()) return;
        const bot =
          readOnly === "1"
            ? (
                await rpc<Array<{ id: string; spaceId: string }>>(
                  "bots/listArchived",
                  {},
                  { requestContext },
                )
              ).find((row) => row.id === botId)
            : await rpc<{ id: string; spaceId: string }>("bots/get", { botId }, { requestContext });
        if (!eligible()) return;
        const verifiedSpace = requestContext.headers["x-rakazo-space-id"];
        if (
          !bot ||
          bot.id !== botId ||
          !verifiedSpace ||
          bot.spaceId !== verifiedSpace ||
          (implicitProfileSpace !== null && implicitProfileSpace !== verifiedSpace)
        )
          return;
        setImplicitProfileSpace((previous) => previous ?? verifiedSpace);
        setDefaultProfileProof({
          scope: mobileOwner,
          botId,
          readOnly: readOnly === "1",
          spaceId: verifiedSpace,
        });
      } catch {
        // A failed read cannot grant navigation; refocus can verify it again.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    profileReady,
    spaceId,
    mobileOwner,
    botId,
    readOnly,
    hasDefaultProfileProof,
    implicitProfileSpace,
    navigation,
  ]);

  useEffect(() => {
    if (!focused) return;
    const next = threadSpaceRequest(spaceId, activeSpaceId);
    if (next.action === "show") {
      setSwitchFailed(false);
      return;
    }
    if (next.action === "unavailable") {
      setSwitchFailed(true);
      return;
    }
    let cancelled = false;
    setSwitchFailed(false);
    const requestedSpaceId = next.spaceId;
    void selectSpace(requestedSpaceId).then((switched) => {
      if (cancelled) return;
      // selectSpace commits the id before it resolves; a failed write rolls it back.
      if (threadSpaceSwitchResult(requestedSpaceId, switched, selectedSpaceId()) === "ready") {
        setActiveSpaceId(requestedSpaceId);
        return;
      }
      setSwitchFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSpaceId, focused, spaceId]);

  if (request.action === "show" && !focusSync.switchFailed)
    return (
      <>
        {owner?.generation !== generation ? <ActivityIndicator color={tokens.foreground} /> : null}
        <View style={{ flex: 1, display: owner?.generation === generation ? "flex" : "none" }}>
          {owner ? (
            <Thread
              key={owner.key}
              ownerUserId={owner.userId}
              sessionEpoch={ready}
              profileScope={profileScope}
            />
          ) : null}
        </View>
      </>
    );
  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: tokens.background,
      }}
    >
      {request.action === "switch" && !focusSync.switchFailed ? (
        <ActivityIndicator color={tokens.foreground} />
      ) : (
        <View style={{ alignItems: "center", gap: 12 }}>
          <Text style={{ color: tokens.foreground, fontSize: 16 }}>
            {t("Could not switch spaces")}
          </Text>
          <Pressable accessibilityRole="button" onPress={() => router.replace("/")}>
            <Text style={{ color: tokens.foreground, fontSize: 16 }}>{t("Return to inbox")}</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

function createThreadHeaderStyles() {
  const tokens = mobileTokens();
  const transparentBackground = transparentColor(tokens.background);
  return StyleSheet.create({
    titleCapsule: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      maxWidth: 220,
      paddingVertical: 4,
      paddingStart: 6,
      paddingEnd: 14,
      borderRadius: 999,
    },
    titleCapsuleFill: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: tokens.border,
      backgroundColor: tokens.card,
    },
    title: {
      color: tokens.foreground,
      fontSize: 18,
      fontWeight: "600",
    },
    circleButton: {
      flex: 1,
      borderRadius: 999,
      alignItems: "center",
      justifyContent: "center",
    },
    composerFill: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: tokens.border,
      backgroundColor: tokens.card,
    },
    headerFade: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      experimental_backgroundImage: `linear-gradient(to bottom, ${tokens.background} 0%, ${tokens.background} 58%, ${transparentBackground} 100%)`,
    },
    composerFade: {
      position: "absolute",
      bottom: "100%",
      left: -20,
      right: -20,
      height: 24,
      experimental_backgroundImage: `linear-gradient(to top, ${tokens.background} 0%, ${transparentBackground} 100%)`,
    },
  });
}

function useThreadProfileNavigation({
  scope,
  botId,
  inGroup,
  readOnly,
  router,
  navigation,
}: {
  scope: MobileScope | null;
  botId?: string;
  inGroup: boolean;
  readOnly: boolean;
  router: Pick<ReturnType<typeof useRouter>, "push">;
  navigation: { isFocused(): boolean };
}) {
  const focused = useIsFocused();
  const binding = useMemo(
    () => (scope && focused ? { scope, botId, inGroup, readOnly } : null),
    [scope, focused, botId, inGroup, readOnly],
  );
  const committedProfile = useRef<typeof binding>(null);
  useLayoutEffect(() => {
    committedProfile.current =
      binding &&
      navigation.isFocused() &&
      !isSpaceSelectionPending() &&
      isMobileScopeCurrent(binding.scope)
        ? binding
        : null;
    return () => {
      committedProfile.current = null;
    };
  }, [binding, navigation]);
  const openBotProfile = useCallback(() => {
    if (
      !binding ||
      committedProfile.current !== binding ||
      !binding.botId ||
      binding.inGroup ||
      !navigation.isFocused() ||
      isSpaceSelectionPending() ||
      !isMobileScopeCurrent(binding.scope)
    )
      return;
    router.push({
      pathname: "/bot-profile",
      params: { botId: binding.botId, ...(binding.readOnly ? { readOnly: "1" } : {}) },
    });
  }, [binding, navigation, router]);
  return openBotProfile;
}

function Thread({
  ownerUserId,
  sessionEpoch,
  profileScope,
}: {
  ownerUserId: string;
  sessionEpoch: number;
  profileScope: MobileScope | null;
}) {
  const focused = useIsFocused();
  const imagePreview = useContext(ImagePreviewContext);
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const styles = useThemedStyles(createThreadHeaderStyles);
  const [botActionsOpen, setBotActionsOpen] = useState(false);
  const { t, locale } = useI18n();
  const navigation = useNavigation();
  const router = useRouter();
  const { width: windowWidth } = useWindowDimensions();
  const nativeHeaderHeight = useHeaderHeight();
  const overlayHeight = iosAtLeast(26) ? nativeHeaderHeight : 0;
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const {
    botId,
    groupId,
    name,
    messageId,
    threadId,
    readOnly: readOnlyParam,
  } = useLocalSearchParams<{
    botId?: string;
    groupId?: string;
    name?: string;
    messageId?: string;
    threadId?: string;
    readOnly?: string;
  }>();
  const readOnly = readOnlyParam === "1";
  const canSpeak = useMessageSpeechAvailable();
  const openBotProfile = useThreadProfileNavigation({
    scope: profileScope,
    botId,
    inGroup: Boolean(groupId),
    readOnly,
    router,
    navigation,
  });
  const [restoring, setRestoring] = useState(false);
  const requestedThreadId = typeof threadId === "string" && threadId ? threadId : undefined;
  const inGroup = Boolean(groupId);
  const call = useCallSession();
  const onCall = Boolean(botId) && call?.botId === botId;
  const replyEventObserver = useRef<(event: AnnouncementEvent) => void>(() => {});
  const refreshDelegatedApprovals = useRef<() => void>(() => {});
  const scroll = useRef<FlatList<ThreadItem<MobileMessage>>>(null);
  const pinnedScroll = useRef<ScrollView>(null);
  const scrollBehavior = useRef(new ThreadScrollBehavior());
  const userDragging = useRef(false);
  const liveScrollBack = useRef(new KeyboardScrollBack({ inverted: true }));
  const pinnedScrollBack = useRef(new KeyboardScrollBack({ inverted: false }));
  useEffect(() => {
    liveScrollBack.current.onDragEnd();
    pinnedScrollBack.current.onDragEnd();
  }, [botId, groupId, requestedThreadId, keyboardVisible]);
  const loadingOlderContent = useRef(false);
  const expandedHistoryThread = useRef<string | null>(null);
  const historyEpoch = useRef(0);
  const jumpGeneration = useRef(0);
  const refreshGeneration = useRef(0);
  const liveSubscribed = useRef(false);
  const liveSubscriptionGeneration = useRef(0);
  const pinnedAroundRef = useRef<{
    botId?: string;
    groupId?: string;
    messageId: string;
    threadId: string;
    newerCursor: number | null;
    coveredThroughSeq?: number;
    probeSeq?: number;
  } | null>(null);
  const jumpScrollTarget = useRef<string | null>(null);
  const jumpAnchor = useRef(new ThreadJumpAnchor());
  const activeBotId = useRef(botId);
  activeBotId.current = botId;
  const activeGroupId = useRef(groupId);
  activeGroupId.current = groupId;
  const routeName = useRef(name);
  routeName.current = name;
  const mentionBotsRefreshGeneration = useRef(0);
  const mentionBotsAppliedGeneration = useRef(0);
  const readVisibleTarget = useRef<string | null>(null);
  const autoSpoken = useRef<string | null>(null);
  const autoSpokenBotId = useRef<string | null>(null);
  const [snap, setSnap] = useState<MobileSnapshot | null>(null);
  // Remount for a different audience. Restore only text from the verified thread below.
  const threadKey = groupId ?? (snap?.sharedChat && snap.botId === botId ? snap.threadId : botId);
  const activeThreadKey = useRef(threadKey);
  activeThreadKey.current = threadKey;
  const [threadScrollState, setThreadScrollState] = useState<ThreadScrollState>(() =>
    scrollBehavior.current.state(),
  );
  const publishThreadScrollState = useCallback((next: ThreadScrollState) => {
    setThreadScrollState((previous) => reconcileThreadScrollState(previous, next));
  }, []);
  useLayoutEffect(() => {
    scrollBehavior.current.openThread(threadKey ?? "");
    // A cold jump can open its window in the same commit that resolves the shared thread key.
    if (!threadKey || expandedHistoryThread.current !== threadKey) {
      expandedHistoryThread.current = null;
      pinnedAroundRef.current = null;
      jumpScrollTarget.current = null;
      jumpAnchor.current.release();
    }
    joinPinnedAfterLayout.current = null;
    loadingOlderContent.current = false;
    publishThreadScrollState(scrollBehavior.current.state());
  }, [threadKey, publishThreadScrollState]);
  const reducedMotion = useReducedMotion();
  const artifactTarget: MobileArtifactTarget | undefined = groupId
    ? { groupId }
    : botId
      ? { botId }
      : undefined;
  const spaceEpoch = useSyncExternalStore(
    subscribeMobileScope,
    currentSpaceSelectionGeneration,
    currentSpaceSelectionGeneration,
  );
  const modelScope = JSON.stringify([ownerUserId, sessionEpoch, spaceEpoch]);
  const latestModelGuidance = snap?.messages.findLast((message) =>
    message.blocks.some(
      (block) => block.kind === "first_run_action" && block.action === "connect_model",
    ),
  )?.id;
  const [modelConnection, setModelConnection] = useState<{ scope: string; connected: boolean }>();
  const snapRef = useRef<MobileSnapshot | null>(null);
  const seenMemoryCleanupNotices = useRef(new Map<string, boolean>());
  const pendingMemoryCleanupClears = useRef(new Set<string>());
  const pendingMemoryCleanupEvents = useRef(
    new Map<
      string,
      {
        seq: number;
        owner: string;
        subscription?: number;
        unconfirmed?: true;
        pending?: boolean;
        clearEventSeq?: number;
        cancelledRunIds?: string[];
      }
    >(),
  );
  const memoryCleanupAlertBlocked = useRef(false);
  const memoryCleanupOwner = JSON.stringify([
    ownerUserId,
    sessionEpoch,
    currentApiBaseGeneration(),
    spaceEpoch,
  ]);
  const memoryCleanupOwnerRef = useRef(memoryCleanupOwner);
  memoryCleanupOwnerRef.current = memoryCleanupOwner;
  const showMemoryCleanupNotice = useCallback(
    (id: string, immediate: boolean) => {
      if (memoryCleanupAlertBlocked.current) return;
      const key = JSON.stringify([memoryCleanupOwner, id]);
      if (
        !immediate &&
        pendingMemoryCleanupClears.current.has(JSON.stringify([memoryCleanupOwner, "bot", botId]))
      )
        return;
      const failed =
        snapRef.current?.threadId === id && snapRef.current.memoryCleanupUnconfirmed === true;
      const previous = seenMemoryCleanupNotices.current.get(key);
      if (!immediate && previous !== undefined && (previous || !failed)) return;
      seenMemoryCleanupNotices.current.set(key, failed);
      Alert.alert(
        t("Clear conversation"),
        immediate
          ? t("Messages cleared. External memory cleanup could not be confirmed.")
          : t("External memory cleanup could not be confirmed."),
      );
    },
    [memoryCleanupOwner, botId, t],
  );
  // The copy saved on this device stays on screen until a live snapshot replaces it.
  const [showingSaved, setShowingSaved] = useState(false);
  const snapshotOrigin = useRef<SavedChatsScope | null>(null);
  const pendingSave = useRef<(() => void) | null>(null);
  const showToolActivity = useToolActivity();
  const streamResponses = useSyncExternalStore(
    subscribeResponseStreaming,
    getCachedResponseStreamingEnabled,
    () => false,
  );
  const streamResponsesRef = useRef(streamResponses);
  streamResponsesRef.current = streamResponses;

  function commitSnap(
    next: MobileSnapshot | null,
    observation?: { clearEventSeq?: number; memoryCleanupSettledAt?: number },
  ) {
    const previous = snapRef.current?.threadId === next?.threadId ? snapRef.current : next;
    if (next) {
      const cleanup = pendingMemoryCleanupEvents.current.get(next.threadId);
      if (
        cleanup?.owner === memoryCleanupOwnerRef.current &&
        (cleanup.subscription === undefined ||
          cleanup.subscription === liveSubscriptionGeneration.current)
      ) {
        if (cleanup.clearEventSeq !== undefined)
          observation = { ...observation, clearEventSeq: cleanup.clearEventSeq };
        next = reconcilePendingThreadSnapshot(next);
        if (cleanup.pending === false)
          observation = { ...observation, memoryCleanupSettledAt: cleanup.seq };
      }
      pendingMemoryCleanupEvents.current.delete(next.threadId);
      if (
        observation?.clearEventSeq !== undefined &&
        previous &&
        shouldResetHistoryAfterClear(
          previous,
          next,
          jumpScrollTarget.current ?? pinnedAroundRef.current?.messageId,
        )
      ) {
        expandedHistoryThread.current = null;
        pinnedAroundRef.current = null;
        jumpScrollTarget.current = null;
        jumpAnchor.current.release();
      }
      if (
        observation?.memoryCleanupSettledAt !== undefined &&
        next.memoryCleanupPending === false &&
        next.memoryCleanupCursor === observation.memoryCleanupSettledAt
      ) {
        const key = JSON.stringify([memoryCleanupOwnerRef.current, next.threadId]);
        if (seenMemoryCleanupNotices.current.get(key) === false)
          seenMemoryCleanupNotices.current.delete(key);
      }
    }
    snapRef.current = next;
    const visible = withLiveStreamingProgress(next, streamResponsesRef.current);
    setSnap((previous) => reconcileVisibleThreadSnapshot(previous, visible));
    return next;
  }

  function reconcilePendingThreadSnapshot(next: MobileSnapshot): MobileSnapshot {
    const cleanup = pendingMemoryCleanupEvents.current.get(next.threadId);
    if (
      !cleanup ||
      cleanup.owner !== memoryCleanupOwnerRef.current ||
      (cleanup.subscription !== undefined &&
        cleanup.subscription !== liveSubscriptionGeneration.current)
    )
      return next;
    // The shared receipt rule keeps an admitted boundary page and still applies cancellation IDs.
    if (cleanup.clearEventSeq !== undefined)
      next = applyThreadClearReceipt(next, {
        clearEventSeq: cleanup.clearEventSeq,
        cancelledRunIds: cleanup.cancelledRunIds,
      });
    return observeMemoryCleanup(
      { ...next, memoryCleanupCursor: next.memoryCleanupCursor ?? next.cursor ?? -1 },
      {
        ...(cleanup.unconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
        ...(typeof cleanup.pending === "boolean" ? { memoryCleanupPending: cleanup.pending } : {}),
      },
      cleanup.seq,
    );
  }

  useEffect(() => {
    commitSnap(snapRef.current);
  }, [streamResponses]);
  const activeThreadId = useRef<string | undefined>(undefined);
  const skillScope = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const [skillCatalog, setSkillCatalog] = useState<{
    scope: string;
    entries: AgentSkillCatalogEntry[];
  }>();
  const agentSkills = skillCatalog?.scope === skillScope ? skillCatalog.entries : [];
  const [mentionBots, setMentionBots] = useState<MobileBot[]>([]);
  const [mentionConnectionsRevision, setMentionConnectionsRevision] = useState(0);
  // The call outlives renders, so its switch check reads the newest bot list from here.
  const mentionBotsRef = useRef<MobileBot[]>([]);
  mentionBotsRef.current = mentionBots;
  const [mentionGroups, setMentionGroups] = useState<MobileGroup[]>([]);
  const [mentionRoutines, setMentionRoutines] = useState<Array<Routine & { botName?: string }>>([]);
  const [mentionConnectors, setMentionConnectors] = useState<
    Array<{
      id: string;
      name: string;
      authStatus: "connected" | "needs_auth";
      connectionId?: string;
    }>
  >([]);
  const attachmentPicks = useRef({ sequence: 0 });
  const [{ pending: pendingAttachments, notice: attachmentNotice }, setAttachmentDraft] = useState<{
    pending: PendingAttachment[];
    notice?: { order: number; message: string };
  }>({ pending: [] });
  const [replyTarget, setReplyTarget] = useState<MobileMessage | null>(null);
  const [replyQuote, setReplyQuote] = useState<string | null>(null);
  const [quoteTarget, setQuoteTarget] = useState<MobileMessage | null>(null);
  const [sending, setSending] = useState(false);
  const preparingSend = useRef(false);
  const feedback = useThreadFeedback(threadKey, newClientNonce);
  const { error, setError } = feedback;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [selectableText, setSelectableText] = useState<string | null>(null);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const loadingNewerContent = useRef(false);
  // A failed newer page waits for the next drag instead of retrying on every scroll event.
  const newerLoadFailed = useRef(false);
  const pinnedScrollMetrics = useRef({ offset: 0, viewport: 0, content: 0 });
  const pageScope = useSyncExternalStore(subscribePageScope, pageScopeKey, pageScopeKey);
  const pageThreadPath = groupId ? "/group-thread" : "/thread";
  const previewScope = JSON.stringify([pageScope, pageThreadPath, threadKey]);
  const previewWindowKey =
    jumpScrollTarget.current ?? pinnedAroundRef.current?.messageId ?? threadKey;
  const previewViewport = usePagePreviewViewport(previewScope, previewWindowKey);
  const joinPinnedAfterLayout = useRef<number | null>(null);
  const [documentArtifactPreview, setDocumentArtifactPreview] =
    useState<DocumentArtifactPreviewTarget | null>(null);
  const [dismissedChoiceQuestions, setDismissedChoiceQuestions] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const readChain = useCallback(
    (messageId: string, before: number | undefined, signal: AbortSignal) =>
      rpc<ThreadMessagePage>(
        "threads/replyChain",
        { ...(groupId ? { groupId } : { botId }), messageId, before },
        { signal },
      ),
    [botId, groupId],
  );
  const chainScope =
    !readOnly && snap && (groupId ? snap.groupId === groupId : snap.botId === botId)
      ? JSON.stringify([previewScope, snap.threadId, snap.memberGrant, snap.observedClearSeq])
      : undefined;
  const chain = useReplyChain(chainScope, snap?.threadId, snap?.messages, readChain);
  const liveOffset = useRef(0);
  const returningToChat = useRef(false);
  const userMessages = useMemo<MobileMessage[]>(
    () =>
      chain.active
        ? chain.messages
        : userVisibleMessages(snap?.messages ?? [], { includePeerReceipts: true }),
    [snap?.messages, chain.active, chain.messages],
  );
  const peerReplies = useMemo(
    () =>
      botId && !groupId && snap?.threadId
        ? threadPeerReplies(botId, snap.threadId, userMessages)
        : undefined,
    [botId, groupId, snap?.threadId, userMessages],
  );
  const reactionView = useMemo(
    () =>
      projectMessageReactions(
        userMessages
          .map((message) => {
            const dismissed = dismissedChoiceQuestions.get(message.id);
            if (!dismissed) return message;
            const blocks = applyLocalChoiceDismissals(message.blocks, dismissed);
            return blocks === message.blocks ? message : { ...message, blocks: [...blocks] };
          })
          .filter((message) =>
            hasVisibleMessagePresentation(
              message.blocks,
              showToolActivity && message.role === "bot",
            ),
          ),
      ),
    [dismissedChoiceQuestions, showToolActivity, userMessages],
  );
  const visibleMessages = reactionView.visibleMessages;
  const groupReplyTimes = useGroupReplyTimes(
    profileScope,
    groupId && groupId === snap?.groupId ? groupId : undefined,
    snap?.threadId,
    visibleMessages,
  );
  const [selectedHelper, setSelectedHelper] = useState<SubagentSelection | null>(null);
  const activeHelper = selectedHelper ? findSubagent(visibleMessages, selectedHelper) : undefined;
  useEffect(() => {
    if (selectedHelper && !activeHelper) setSelectedHelper(null);
  }, [selectedHelper, activeHelper]);
  const readDelegatedApprovals = useCallback(
    (dispatchMessageIds: string[], signal: AbortSignal) =>
      rpc<DelegatedApproval[]>(
        "threads/delegatedApprovals",
        { botId, dispatchMessageIds },
        { signal },
      ),
    [botId],
  );
  const { byDispatch: delegatedApprovals, refresh: refreshDelegated } = useDelegatedApprovals(
    botId && !inGroup && !readOnly && !showingSaved && snap?.botId === botId
      ? JSON.stringify([ownerUserId, sessionEpoch, spaceEpoch, snap.threadId])
      : undefined,
    visibleMessages,
    readDelegatedApprovals,
  );
  useLayoutEffect(() => {
    refreshDelegatedApprovals.current = refreshDelegated;
    return () => {
      refreshDelegatedApprovals.current = () => {};
    };
  }, [refreshDelegated]);
  const answerDelegated = useCallback(
    async (approval: DelegatedApproval, action: string) => {
      if (!botId || readOnly || activeBotId.current !== botId) return;
      try {
        await rpc("threads/answerDelegatedApproval", {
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
    },
    [botId, readOnly],
  );
  const latestMessageId = visibleMessages.at(-1)?.id ?? null;
  const latestBotMessageId = useMemo(
    () => latestBotTextMessageId(visibleMessages),
    [visibleMessages],
  );
  const activePendingAttachments = attachmentsForThread(pendingAttachments, threadKey);
  const [imageChoice, setImageChoice] = useState<{
    thread: string | undefined;
    value: ImageHandling;
  }>({ thread: threadKey, value: "confirm" });
  const imageHandling = imageChoice.thread === threadKey ? imageChoice.value : "confirm";
  const [imageAdmission, setImageAdmission] = useState<{
    key: string;
    status: ImageInputStatus;
    botId?: string;
  }>();
  const hasPendingImages = activePendingAttachments.some((item) =>
    item.mimeType.startsWith("image/"),
  );

  const composerRef = useRef<ThreadComposerHandle>(null);
  const [imageQuery, setImageQuery] = useState("");
  const imageTarget = imageQuery
    ? (JSON.parse(imageQuery) as { text?: string; botId?: string })
    : undefined;
  const imageAdmissionKey = JSON.stringify([
    threadKey,
    imageTarget ? imageInputRouteKey(imageTarget) : null,
    snap?.run,
    focused,
    mentionBots.find((bot) => bot.id === botId),
  ]);
  useEffect(() => {
    if (!hasPendingImages || !imageQuery) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void rpc<{ status: ImageInputStatus; botId?: string }>(
        "threads/imageInput",
        JSON.parse(imageQuery),
      ).then(
        ({ status, botId }) => {
          if (!cancelled) setImageAdmission({ key: imageAdmissionKey, status, botId });
        },
        () => {
          if (!cancelled) setImageAdmission({ key: imageAdmissionKey, status: "unknown" });
        },
      );
    }, IMAGE_INPUT_PREVIEW_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hasPendingImages, imageQuery, imageAdmissionKey]);
  const previewModelBotId =
    (imageAdmission?.key === imageAdmissionKey ? imageAdmission.botId : undefined) ??
    imageTarget?.botId;
  useChatOnScreen();
  const replyPage = useRef<{ page: { id: string; title: string }; scope: string } | null>(null);
  const updateImageQuery = useCallback(
    (text: string, mentions: ComposerMention[]) => {
      const plan = resolveComposerSendPlan({ text, mentions, hasAttachments: true });
      const selectedPage = replyPage.current;
      const page =
        !plan.rerouteGroupId && selectedPage?.scope === previewScope
          ? pageReply(plan.trimmed, snap?.messages ?? [], selectedPage.page, replyTarget?.id)
          : undefined;
      setImageQuery(
        JSON.stringify({
          ...(plan.rerouteGroupId
            ? { groupId: plan.rerouteGroupId }
            : groupId
              ? { groupId }
              : { botId }),
          text: plan.trimmed,
          pageContext: page?.pageContext,
          replyToMessageId: plan.rerouteGroupId
            ? undefined
            : (page?.replyToMessageId ?? replyTarget?.id ?? chain.target?.id),
          mentions: plan.mentionPayload,
        }),
      );
    },
    [botId, groupId, previewScope, replyTarget?.id, snap?.messages, chain.target?.id],
  );
  const pageCards = useMemo(() => newestPageCards(snap?.messages ?? []), [snap?.messages]);
  const composerEmptied = useCallback(() => {
    replyPage.current = null;
  }, []);
  useFocusEffect(
    useCallback(() => {
      if (readOnly || pageScope !== pageScopeKey()) return;
      const handle = composerRef.current;
      const reply = handle ? takePageReply(pageThreadPath, threadKey) : null;
      if (!handle || !reply) return;
      handle.addReply(reply.text);
      setReplyTarget(null);
      setReplyQuote(null);
      replyPage.current = { page: reply.page, scope: previewScope };
    }, [threadKey, readOnly, pageScope, pageThreadPath, previewScope]),
  );
  const [, updateExample] = useState(0);
  const exampleTarget = useRef<{
    botId?: string;
    groupId?: string;
    readOnly: boolean;
    scope: MobileScope | null;
    ready: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    exampleTarget.current = {
      botId,
      groupId,
      readOnly,
      scope: profileScope,
      ready: snap?.botId === botId && !showingSaved && !restoring,
    };
    return () => {
      exampleTarget.current = null;
    };
  }, [botId, groupId, readOnly, profileScope, snap?.botId, showingSaved, restoring]);
  const templateExample =
    botId && !groupId && !readOnly && profileScope ? readMobileBotExample(botId) : null;
  function insertTemplateExample() {
    if (!templateExample) return;
    const result = insertMobileBotExample(
      templateExample,
      (text) =>
        composerRef.current?.insertTextIfEmpty(text, templateExample.botId, () => {
          const target = exampleTarget.current;
          const current = snapRef.current;
          return Boolean(
            target &&
              target.botId === templateExample.botId &&
              !target.groupId &&
              !target.readOnly &&
              target.ready &&
              current?.botId === templateExample.botId &&
              !isWorkingStatus(current.run?.status) &&
              !current.activeRuns?.some((run) => isWorkingStatus(run.status)) &&
              target.scope &&
              isMobileScopeCurrent(target.scope) &&
              !preparingSend.current,
          );
        }) ?? false,
    );
    if (result === "inserted") updateExample((n) => n + 1);
  }
  const composerMentionTargets = useMemo(
    () =>
      buildComposerMentionOptions({
        query: "",
        includeEveryone: inGroup,
        currentGroupId: groupId,
        bots: mentionBots
          .filter((bot) => bot.chatAccess?.kind !== "member")
          .map((bot) => ({
            id: bot.id,
            name: bot.name,
            color: bot.color,
          })),
        groups: mentionGroups.map((group) => ({
          id: group.id,
          name: group.name,
        })),
        routines: mentionRoutines.map((routine) => ({
          id: routine.id,
          name: routine.name,
          crons: routine.crons,
          botId: routine.botId,
          botName: routine.botName,
        })),
        connectors: mentionConnectors,
      }),
    [groupId, inGroup, mentionBots, mentionConnectors, mentionGroups, mentionRoutines],
  );
  const storedArtifactDescriptions = useMemo(
    () => messageAttachmentLabels(visibleMessages),
    [visibleMessages],
  );
  const pendingAttachmentDescriptions = attachmentLabels(
    activePendingAttachments.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      size: attachment.size,
    })),
  );
  const currentBot = botId ? mentionBots.find((bot) => bot.id === botId) : undefined;
  const memberChat = Boolean(snap?.memberGrant || currentBot?.chatAccess?.kind === "member");
  const canManageBot = !memberChat && Boolean(botId && (currentBot || snap?.botId === botId));
  const showWork = !!botId && !groupId && !readOnly && canManageBot && !!snap && !showingSaved;
  const headerHeight = showWork ? 0 : overlayHeight;
  const displayName = currentBot?.name ?? name;
  const composerPrompt = displayName ? t("Message {name}", { name: displayName }) : t("Message…");
  const notificationThreadId = snap?.threadId ?? requestedThreadId ?? currentBot?.threadId;
  activeThreadId.current = notificationThreadId ?? undefined;
  const currentBotStatus = snap ? snap.run?.status : currentBot?.status;
  const runs = snap?.activeRuns ?? (snap?.run ? [snap.run] : []);
  const workStatus = selectRunStatus(snap ?? null, runs, false);
  const workBot = inGroup
    ? snap?.members?.find((member) => member.botId === workStatus?.run.botId)
    : currentBot;
  const workLabel = workStatus
    ? isToolAction(workStatus.kind)
      ? t(toolActivityLabels[workStatus.kind])
      : {
          queued: t("Queued"),
          working: t("Working…"),
          replying: t("Replying…"),
          model: t("Waiting for the model"),
          thinking: t("Thinking"),
          shell: t("Running a command"),
          read_file: t("Reading a file"),
          write_file: t("Writing a file"),
          list_files: t("Listing files"),
          file: workStatus.generatedKiB
            ? `${t("Working with a file")} · ${workStatus.generatedKiB} KiB`
            : t("Working with a file"),
          subagent: t("Delegating to a subagent"),
          history: t("Searching chat history"),
          web_search: t("Searching the web"),
          browser: t("Browsing the web"),
          computer: t("Using the computer"),
          tool: t("Using a tool"),
        }[workStatus.kind]
    : undefined;
  const quotaWaits = (snap?.activeRuns ?? (snap?.run ? [snap.run] : [])).flatMap((run) => {
    if (run.status !== "waiting_limit" || !run.quotaWaitUntil) return [];
    const bot = inGroup ? snap?.members?.find((member) => member.botId === run.botId) : currentBot;
    const time = formatMessageTime(run.quotaWaitUntil, dateLocaleForUi(locale));
    if (!time) return [];
    return [
      {
        id: run.id,
        bot,
        botId: run.botId,
        label: run.quotaWaitForComputer
          ? t("Waiting for the computer before retrying.")
          : t("Model limit reached. Resuming at {time}.", { time }),
      },
    ];
  });
  const working =
    (inGroup
      ? runs.some((run) => isWorkingStatus(run.status))
      : isWorkingStatus(currentBotStatus)) || quotaWaits.length > 0;

  const [stopReplyAnnouncements, observeReplyEvent] = useReplyAnnouncements(
    JSON.stringify([ownerUserId, sessionEpoch, profileScope, snap?.threadId]),
    snap,
    readOnly || showingSaved || onCall,
  );

  useLayoutEffect(() => {
    replyEventObserver.current = observeReplyEvent;
    return () => {
      replyEventObserver.current = () => {};
    };
  }, [observeReplyEvent]);

  const autoSpeakTarget = useRef<object | null>(null);
  useLayoutEffect(() => {
    autoSpeakTarget.current = botId && !inGroup && !readOnly && !showingSaved ? {} : null;
    return () => {
      autoSpeakTarget.current = null;
    };
  }, [botId, inGroup, readOnly, showingSaved, call?.botId]);
  const speakFinishedReply = useCallback(() => {
    if (!botId || inGroup || readOnly || !currentBot || currentBot.chatAccess?.kind === "member")
      return;
    const legacyServer = currentBot.autoSpeakInherited === undefined;
    const decision = nextAutoSpeakAction({
      botId: currentBot.id,
      autoSpeak: !getCallSnapshot() && (!legacyServer || currentBot.autoSpeak),
      focused: AppState.currentState === "active" && navigation.isFocused(),
      snapshotReady: snap?.botId === currentBot.id && !showingSaved,
      lastSpokenBotId: autoSpokenBotId.current,
      lastSpokenMessageId: autoSpoken.current,
      runStatus: snap?.run?.status,
      messages: snap?.messages ?? [],
    });
    if (decision.action === "seed") {
      autoSpokenBotId.current = currentBot.id;
      autoSpoken.current = decision.messageId;
      return;
    }
    if (decision.action !== "speak") return;
    autoSpokenBotId.current = currentBot.id;
    autoSpoken.current = decision.messageId;
    const owner = captureMobileScope();
    const scope = autoSpeakTarget.current;
    const playbackRevision = voicePlaybackRevision();
    const current = () => {
      const shown = snapRef.current;
      return (
        isMobileScopeCurrent(owner) &&
        scope !== null &&
        autoSpeakTarget.current === scope &&
        shown?.threadId === snap?.threadId &&
        shown?.messages.some(({ id }) => id === decision.messageId) === true &&
        AppState.currentState === "active" &&
        navigation.isFocused() &&
        !getCallSnapshot()
      );
    };
    const speak = () => {
      if (
        !current() ||
        autoSpoken.current !== decision.messageId ||
        voicePlaybackRevision() !== playbackRevision
      )
        return;
      void speakText(decision.text, {
        botId: currentBot.id,
        isCurrent: current,
        speaker: {
          name: currentBot.name,
          color: resolvePersonaColorDef(currentBot.id, currentBot.color).light,
        },
      }).catch(() => undefined);
    };
    if (legacyServer) {
      speak();
    } else {
      void rpc<ReadAloudEffective>("preferences/readAloudForBot", { botId: currentBot.id })
        .then(({ enabled }) => {
          if (enabled) speak();
        })
        .catch(() => undefined);
    }
  }, [
    botId,
    inGroup,
    currentBot,
    navigation,
    showingSaved,
    readOnly,
    onCall,
    snap?.botId,
    snap?.threadId,
    snap?.messages,
    snap?.run?.status,
  ]);

  const speakFinishedReplyRef = useRef(speakFinishedReply);
  useLayoutEffect(() => {
    speakFinishedReplyRef.current = speakFinishedReply;
  }, [speakFinishedReply]);

  const invalidatePendingSpeech = useCallback(() => {
    if (autoSpeakTarget.current) autoSpeakTarget.current = {};
  }, []);
  useFocusEffect(useCallback(() => invalidatePendingSpeech, [invalidatePendingSpeech]));
  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") speakFinishedReplyRef.current();
      else invalidatePendingSpeech();
    });
    return () => appState.remove();
  }, [invalidatePendingSpeech]);

  useEffect(() => speakFinishedReply(), [speakFinishedReply]);

  // Profile edits and package activation can change slash commands while this thread stays mounted.
  useEffect(() => {
    if (!focused || readOnly || memberChat) return;
    const controller = new AbortController();
    void rpc("agentSkills/list", {}, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted || skillScope !== mobileScopeKey()) return;
        setSkillCatalog({
          scope: skillScope,
          entries: AgentSkillCatalogEntrySchema.array().parse(value),
        });
      })
      // A failed refresh is not evidence that the selected command was removed.
      .catch(() => undefined);
    return () => controller.abort();
  }, [focused, readOnly, skillScope, memberChat]);

  useEffect(() => {
    publishThreadScrollState(scrollBehavior.current.state());
  }, [threadKey, publishThreadScrollState]);

  const refreshMentionBots = useCallback(async () => {
    if (!botId && !groupId) return;
    const generation = ++mentionBotsRefreshGeneration.current;
    const targetBotId = botId;
    try {
      const bots = await rpc<MobileBot[]>("bots/list");
      // Apply any successful response that is still the newest applied so far.
      // A later failed refresh must not discard an earlier success.
      if (generation < mentionBotsAppliedGeneration.current) return;
      if (targetBotId !== activeBotId.current) return;
      mentionBotsAppliedGeneration.current = generation;
      setMentionBots((current) => retainUnchangedBotRoster(current, bots));
      if (targetBotId) {
        const next = bots.find((bot) => bot.id === targetBotId);
        // Read the route name from a ref so renaming does not recreate this
        // callback (and restart the SSE subscription that depends on it).
        if (next?.name && next.name !== routeName.current) {
          router.setParams({ name: next.name });
        }
      }
    } catch {
      // Keep the last known roster if refresh fails. Before any, use the bots saved with the
      // inbox, so a saved chat offline keeps its bot's colour and avatar.
      if (mentionBotsAppliedGeneration.current !== 0) return;
      const saved = await loadSavedInbox();
      if (!saved || mentionBotsAppliedGeneration.current !== 0) return;
      if (targetBotId !== activeBotId.current) return;
      setMentionBots((current) => (current.length ? current : saved.bots));
    }
  }, [botId, groupId, router]);

  useEffect(() => {
    void rpc<MobileGroup[]>("groups/list")
      .then(setMentionGroups)
      .catch(() => setMentionGroups([]));
  }, [refreshMentionBots]);

  useEffect(() => {
    if (mentionBots.length === 0) {
      setMentionRoutines([]);
      setMentionConnectors([]);
      return;
    }
    let cancelled = false;
    const botNameById = new Map(mentionBots.map((bot) => [bot.id, bot.name]));
    void Promise.all(
      mentionBots
        .filter((bot) => bot.chatAccess?.kind !== "member")
        .map((bot) =>
          rpc<Routine[]>("routines/list", { botId: bot.id })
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
      rpc<Connection[]>("connections/list").catch(() => [] as Connection[]),
      rpc<ConnectionCatalogItem[]>("connections/catalog", {}).catch(
        () => [] as ConnectionCatalogItem[],
      ),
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
  }, [mentionBots, mentionConnectionsRevision]);

  function isCurrentTarget(targetBotId: string | undefined, targetGroupId: string | undefined) {
    return activeBotId.current === targetBotId && activeGroupId.current === targetGroupId;
  }

  useLayoutEffect(() => {
    navigation.setOptions({
      title: displayName || t("Thread"),
      // Messages scroll under the bar. The list is inverted, so iOS would draw the header's scroll
      // edge effect at its flipped top, above the composer.
      headerTransparent: iosAtLeast(26),
      ...(iosAtLeast(26) ? { headerStyle: { backgroundColor: "transparent" } } : {}),
      scrollEdgeEffects: { top: "hidden" },
      headerTitle: () => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={!inGroup && botId ? t("Profile") : displayName || t("Thread")}
          disabled={inGroup || !botId}
          onPress={openBotProfile}
        >
          <GlassSurface style={styles.titleCapsule} fallbackStyle={styles.titleCapsuleFill}>
            {!inGroup && currentBot ? (
              <BotAvatar
                color={currentBot.color}
                identity={currentBot.id}
                size={28}
                status={currentBotStatus}
                muted={currentBot.notifyOnFinish === false}
              />
            ) : null}
            <Text numberOfLines={1} style={styles.title}>
              {chain.active ? t("Replies") : displayName || t("Thread")}
            </Text>
          </GlassSurface>
        </Pressable>
      ),
      ...(iosAtLeast(26)
        ? {
            unstable_headerRightItems: () => [
              {
                type: "button" as const,
                accessibilityLabel: inGroup ? t("Group settings") : t("Bot actions"),
                icon: { type: "sfSymbol" as const, name: inGroup ? "gearshape" : "ellipsis" },
                onPress: inGroup
                  ? () =>
                      router.push({
                        pathname: "/group-settings",
                        params: { groupId: groupId ?? "" },
                      })
                  : showBotActions,
              },
            ],
          }
        : {}),
      headerRight: () =>
        inGroup ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Group settings")}
            hitSlop={8}
            onPress={() =>
              router.push({
                pathname: "/group-settings",
                params: { groupId: groupId ?? "" },
              })
            }
          >
            <NativeSymbol
              ios="gearshape"
              android="settings-outline"
              size={21}
              color={tokens.foreground}
            />
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Bot actions")}
            hitSlop={8}
            onPress={showBotActions}
          >
            <NativeSymbol
              ios="ellipsis"
              android="ellipsis-horizontal"
              size={21}
              color={tokens.foreground}
            />
          </Pressable>
        ),
      ...(chain.active
        ? trailingHeaderOptions(t("Done"), () => {
            if (jumpScrollTarget.current || pinnedAroundRef.current) {
              jumpAnchor.current.resumeAfterReplies(pinnedScrollMetrics.current.offset);
            } else {
              returningToChat.current = true;
            }
            chain.close();
          })
        : readOnly
          ? trailingHeaderOptions(t("Restore"), () => void restoreConversation(), restoring)
          : {}),
    });
  }, [
    openBotProfile,
    chain.active,
    chain.close,
    readOnly,
    restoring,
    botId,
    canManageBot,
    currentBot,
    currentBotStatus,
    displayName,
    groupId,
    inGroup,
    navigation,
    router,
    t,
    tokens,
    colorScheme,
    styles,
  ]);

  async function restoreConversation() {
    if (!botId || restoring) return;
    setRestoring(true);
    try {
      await restoreArchivedBot(botId);
      router.setParams({ readOnly: "0" });
    } catch (cause) {
      Alert.alert(t("Could not restore bot"), errorText(cause, t("Try again.")));
    } finally {
      setRestoring(false);
    }
  }

  function leaveBot() {
    router.dismissAll();
    router.replace("/");
  }

  function clearConversation() {
    if (!botId) return;
    const owner = memoryCleanupOwner;
    const targetThreadId = snapRef.current?.threadId;
    const cleanupKey = JSON.stringify([owner, "bot", botId]);
    if (cleanupKey && pendingMemoryCleanupClears.current.has(cleanupKey)) return;
    if (cleanupKey) {
      pendingMemoryCleanupClears.current.add(cleanupKey);
      if (targetThreadId)
        seenMemoryCleanupNotices.current.delete(JSON.stringify([owner, targetThreadId]));
    }
    const epoch = historyEpoch.current;
    const requestSnapshot = snapRef.current;
    void rpc<{
      ok: true;
      threadId?: string;
      clearEventSeq?: number;
      cancelledRunIds?: string[];
      memoryCleanupUnconfirmed?: true;
      memoryCleanupPending?: boolean;
      memoryCleanupCursor?: number;
    }>("threads/clear", { botId })
      .then((result) => {
        if (cleanupKey) pendingMemoryCleanupClears.current.delete(cleanupKey);
        if (
          memoryCleanupOwnerRef.current !== owner ||
          activeBotId.current !== botId ||
          (targetThreadId && result.threadId && result.threadId !== targetThreadId) ||
          (targetThreadId && snapRef.current && snapRef.current.threadId !== targetThreadId) ||
          (result.threadId && snapRef.current && snapRef.current.threadId !== result.threadId)
        )
          return;
        if (!snapRef.current && result.threadId) {
          const previous = pendingMemoryCleanupEvents.current.get(result.threadId);
          const sameOwner = previous?.owner === owner;
          const receiptSeq = result.memoryCleanupCursor ?? -1;
          const clearEventSeq = Math.max(
            sameOwner ? (previous.clearEventSeq ?? -1) : -1,
            result.clearEventSeq ?? -1,
          );
          const cancelledRunIds =
            result.cancelledRunIds || (sameOwner && previous.cancelledRunIds)
              ? [
                  ...new Set([
                    ...(sameOwner ? (previous.cancelledRunIds ?? []) : []),
                    ...(result.cancelledRunIds ?? []),
                  ]),
                ]
              : undefined;
          const pending =
            sameOwner && previous.seq > receiptSeq
              ? previous.pending
              : (result.memoryCleanupPending ?? (sameOwner ? previous.pending : undefined));
          pendingMemoryCleanupEvents.current.set(result.threadId, {
            seq: Math.max(sameOwner ? previous.seq : -1, receiptSeq),
            owner,
            ...(result.memoryCleanupUnconfirmed || (sameOwner && previous.unconfirmed)
              ? { unconfirmed: true }
              : {}),
            ...(pending !== undefined ? { pending } : {}),
            ...(clearEventSeq >= 0
              ? {
                  clearEventSeq,
                  cancelledRunIds,
                }
              : {}),
          });
          return;
        }
        if (snapRef.current) {
          seenMemoryCleanupNotices.current.delete(
            JSON.stringify([owner, snapRef.current.threadId]),
          );
          commitSnap(
            observeMemoryCleanup(
              snapRef.current,
              result,
              result.memoryCleanupCursor ??
                snapRef.current.memoryCleanupCursor ??
                snapRef.current.cursor ??
                -1,
              snapRef.current.cursor ?? -1,
            ),
            {
              memoryCleanupSettledAt:
                result.memoryCleanupPending === false ? result.memoryCleanupCursor : undefined,
            },
          );
        }
        if (
          (snapRef.current?.memoryCleanupUnconfirmed || snapRef.current?.memoryCleanupPending) &&
          (result.memoryCleanupUnconfirmed || result.memoryCleanupPending) &&
          snapRef.current
        ) {
          showMemoryCleanupNotice(snapRef.current.threadId, true);
        } else if (
          snapRef.current?.memoryCleanupUnconfirmed ||
          snapRef.current?.memoryCleanupPending
        ) {
          showMemoryCleanupNotice(snapRef.current.threadId, false);
        }
        if (epoch !== historyEpoch.current) return;
        if (snapRef.current && result.clearEventSeq !== undefined) {
          commitSnap(
            applyThreadClearReceipt(snapRef.current, {
              clearEventSeq: result.clearEventSeq,
              cancelledRunIds: result.cancelledRunIds,
            }),
            { clearEventSeq: result.clearEventSeq },
          );
          return;
        }
        if (snapRef.current && hasNewThreadWork(snapRef.current, requestSnapshot)) {
          void refresh().catch(() => undefined);
          return;
        }
        expandedHistoryThread.current = null;
        pinnedAroundRef.current = null;
        jumpScrollTarget.current = null;
        jumpAnchor.current.release();
        historyEpoch.current += 1;
        commitSnap(
          snapRef.current
            ? { ...snapRef.current, messages: [], olderCursor: null, run: null }
            : snapRef.current,
        );
      })
      .catch((err: unknown) => {
        Alert.alert(t("Could not clear conversation"), errorText(err, t("Try again.")), [
          {
            text: t("Close"),
            onPress: () => {
              if (cleanupKey) pendingMemoryCleanupClears.current.delete(cleanupKey);
              if (
                memoryCleanupOwnerRef.current === owner &&
                activeBotId.current === botId &&
                (!targetThreadId || snapRef.current?.threadId === targetThreadId) &&
                (snapRef.current?.memoryCleanupUnconfirmed || snapRef.current?.memoryCleanupPending)
              )
                showMemoryCleanupNotice(snapRef.current.threadId, false);
            },
          },
        ]);
      });
  }

  const canCall = Boolean(
    botId && !inGroup && !readOnly && !showingSaved && snap?.botId === botId && !memberChat,
  );
  const voiceCallEntry = useRef<{ controller: AbortController; starting: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!focused || !canCall) return;
    const controller = new AbortController();
    voiceCallEntry.current = { controller, starting: false };
    return () => {
      controller.abort();
      voiceCallEntry.current = null;
    };
  }, [focused, botId, canCall]);

  function chooseModelFor(targetBotId: string) {
    if (
      (targetBotId === botId && memberChat) ||
      mentionBots.some((bot) => bot.id === targetBotId && bot.chatAccess?.kind === "member")
    ) {
      router.push("/(settings)/models");
    } else {
      router.push({ pathname: "/bot-settings", params: { botId: targetBotId } });
    }
  }

  const botActions = !canManageBot
    ? [{ text: t("Profile"), onPress: openBotProfile, destructive: false }]
    : [
        { text: t("Profile"), onPress: openBotProfile },
        {
          text: t("Chat settings"),
          onPress: () =>
            router.push({
              pathname: "/bot-settings",
              params: { botId: botId ?? "" },
            }),
        },
        {
          text: t("Open computer"),
          onPress: () =>
            router.push({
              pathname: "/computer",
              params: { botId: botId ?? "", name: displayName ?? t("Bot") },
            }),
        },
        {
          text: t("Clear conversation"),
          destructive: true,
          onPress: () =>
            Alert.alert(
              t("Clear conversation?"),
              t(
                "This removes every message and stops current work. The bot, computer, memory, and routines are kept.",
              ),
              [
                { text: t("Cancel"), style: "cancel" },
                { text: t("Clear"), style: "destructive", onPress: clearConversation },
              ],
            ),
        },
        {
          text: t("Archive"),
          onPress: () =>
            void rpc("bots/archive", { botId })
              .then(leaveBot)
              .catch((error) =>
                Alert.alert(t("Could not archive bot"), errorText(error, t("Try again."))),
              ),
        },
        {
          text: t("Delete…"),
          destructive: true,
          onPress: () =>
            confirmDeleteBot({ id: botId ?? "", name: displayName || t("Bot") }, leaveBot),
        },
      ];

  function showBotActions() {
    if (!botId) return;
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: name || t("Bot"),
          userInterfaceStyle: colorScheme,
          options: [...botActions.map((action) => action.text), t("Cancel")],
          cancelButtonIndex: botActions.length,
          destructiveButtonIndex: botActions.flatMap((action, index) =>
            action.destructive ? [index] : [],
          ),
        },
        (index) => botActions[index]?.onPress(),
      );
      return;
    }
    setBotActionsOpen(true);
  }

  /** Shows the chat's saved copy until live data for it arrives; never under a search jump. */
  function showSavedThread(signal: AbortSignal) {
    const target = savedChatTarget({ botId, groupId });
    // Another chat's messages must never stay on screen under this chat's name.
    if (snapRef.current && savedChatTarget(snapRef.current) !== target) {
      commitSnap(null);
      setShowingSaved(false);
    }
    void savedChatsScope().then((scope) => {
      if (signal.aborted || !scope) return;
      const onScreen = snapRef.current;
      if (messageId || (onScreen && savedChatTarget(onScreen) === target)) return;
      const saved = readSavedThread(scope, target);
      if (!saved) return;
      snapshotOrigin.current = scope;
      commitSnap(saved);
      setShowingSaved(true);
    });
  }

  async function refresh() {
    if (!botId && !groupId) return;
    const targetBotId = botId;
    const targetGroupId = groupId;
    const targetThreadKey = activeThreadKey.current;
    const epoch = historyEpoch.current;
    const origin = {
      sessionGeneration: currentSessionGeneration(),
      selectionId: selectedSpaceId(),
    };
    const generation = ++refreshGeneration.current;
    const next = await rpc<MobileSnapshot>("threads/get", {
      ...(targetGroupId
        ? { groupId: targetGroupId }
        : { botId: targetBotId!, includeWaitingQuestions: true }),
      includeRunActivity: true,
    });
    if (
      origin.sessionGeneration !== currentSessionGeneration() ||
      origin.selectionId !== selectedSpaceId()
    )
      return;
    const scope = await liveSavedChatsScope();
    if (
      !scope ||
      scope.sessionGeneration !== origin.sessionGeneration ||
      scope.selectionId !== origin.selectionId ||
      !isIntegrationsScopeCurrent(scope)
    )
      return;
    // Only the newest started refresh may commit. Threads also receive live
    // events; an older snapshot must not overwrite those while a newer refresh
    // is already in flight. The subscription starts from the snapshot returned
    // here, so a discarded fetch must not supply its cursor.
    const result = mobileThreadRefreshResult({
      fetched: next,
      onScreen: snapRef.current,
      requestGeneration: generation,
      currentGeneration: refreshGeneration.current,
      requestEpoch: epoch,
      currentEpoch: historyEpoch.current,
      targetBotId,
      targetGroupId,
      activeBotId: activeBotId.current,
      activeGroupId: activeGroupId.current,
    });
    if (result.commit) {
      const committed = mergeMobileSnapshot(
        snapRef.current,
        next,
        expandedHistoryThread.current === next.threadId,
      );
      snapshotOrigin.current = scope;
      pendingSave.current = null;
      const accepted = commitSnap(committed, {
        memoryCleanupSettledAt:
          next.memoryCleanupPending === false
            ? (next.memoryCleanupCursor ?? next.cursor)
            : undefined,
      });
      if (accepted) writeSavedThread(scope, savedChatTarget(accepted), accepted);
      setShowingSaved(false);
    }
    if (isCurrentTarget(targetBotId, targetGroupId)) {
      feedback.refreshed(targetThreadKey);
    }
    return (result.commit ? snapRef.current : result.snapshot) ?? undefined;
  }

  async function applyMessageJump(target: { botId?: string; groupId?: string; messageId: string }) {
    const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
    const epoch = historyEpoch.current;
    jumpGeneration.current += 1;
    const jumpId = jumpGeneration.current;
    const scope = await liveSavedChatsScope();
    if (!scope || !isIntegrationsScopeCurrent(scope)) return;
    const snap = await rpc<MobileSnapshot>("threads/get", {
      ...threadTarget,
      ...(!target.groupId && { includeWaitingQuestions: true }),
      includeRunActivity: true,
    });
    // The epoch check drops a jump that raced a conversation clear (or a bot switch); the
    // generation check drops an older same-thread jump that finished after a newer one.
    if (
      epoch !== historyEpoch.current ||
      jumpId !== jumpGeneration.current ||
      !isIntegrationsScopeCurrent(scope)
    )
      return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    const atDispatch = reconcilePendingThreadSnapshot(mergeMobileSnapshot(snapRef.current, snap));
    const requestCursor = Math.max(
      snap.cursor ?? -1,
      atDispatch?.threadId === snap.threadId ? (atDispatch.cursor ?? -1) : -1,
    );
    // The page read must follow its target snapshot, including on a cold or cross-thread jump.
    const requestedPage = await rpc<MobileMessagePage>("threads/messages", {
      ...threadTarget,
      around: { messageId: target.messageId },
    });
    if (
      epoch !== historyEpoch.current ||
      jumpId !== jumpGeneration.current ||
      !isIntegrationsScopeCurrent(scope)
    )
      return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    const latest = reconcilePendingThreadSnapshot(mergeMobileSnapshot(snapRef.current, snap));
    const page = protectMobileMessagePage(latest, requestedPage, requestCursor);
    const targetInPage = Boolean(page?.messages.some((message) => message.id === target.messageId));
    const opened = targetInPage && page ? openThreadWindow(latest, page) : null;
    const targetInSnapshot =
      page === null &&
      userVisibleMessages(latest.messages, { includePeerReceipts: true }).some(
        (message) => message.id === target.messageId,
      );
    const jumpTarget = targetInPage || targetInSnapshot ? target.messageId : null;
    expandedHistoryThread.current = jumpTarget ? latest.threadId : null;
    pinnedAroundRef.current = opened
      ? {
          ...threadTarget,
          messageId: target.messageId,
          threadId: opened.snapshot.threadId,
          newerCursor: opened.newerCursor,
        }
      : null;
    jumpAnchor.current.begin(jumpTarget);
    jumpScrollTarget.current = jumpTarget;
    newerLoadFailed.current = false;
    joinPinnedAfterLayout.current = null;
    pinnedScrollMetrics.current = { offset: 0, viewport: 0, content: 0 };
    // Publish the jump refs even when the opened snapshot is already visible.
    setThreadScrollState(scrollBehavior.current.state());
    snapshotOrigin.current = scope;
    commitSnap(opened?.snapshot ?? latest);
    setShowingSaved(false);
  }

  async function loadNewerMessages() {
    const pinned = pinnedAroundRef.current;
    if (
      (!botId && !groupId) ||
      pinned?.newerCursor == null ||
      loadingNewerContent.current ||
      newerLoadFailed.current
    )
      return;
    loadingNewerContent.current = true;
    setLoadingNewer(true);
    const epoch = historyEpoch.current;
    const probe = pinned.probeSeq ?? pinned.newerCursor + 1;
    const requestCursor = snapRef.current?.cursor ?? -1;
    let visibleUnchanged = false;
    try {
      // Pages come back centered on the seq, so the one after the cursor overlaps what is loaded.
      const requestedPage = await rpc<MobileMessagePage & { coveredThroughSeq?: number }>(
        "threads/messages",
        {
          ...(groupId ? { groupId } : { botId: botId! }),
          around: { seq: probe },
        },
      );
      if (epoch !== historyEpoch.current || pinnedAroundRef.current !== pinned || !snapRef.current)
        return;
      const page = protectMobileMessagePage(snapRef.current, requestedPage, requestCursor);
      if (!page) return;
      const visibleBefore = threadWindowMessages(
        snapRef.current.messages,
        pinned.newerCursor,
      ).length;
      const reported = page.coveredThroughSeq ?? null;
      const carried =
        reported == null ? undefined : Math.max(pinned.coveredThroughSeq ?? reported, reported);
      const next = appendNewerThreadPage(
        snapRef.current,
        pinned.newerCursor,
        page,
        reported == null ? null : carried,
      );
      const step = forwardProbeAfterPage({
        probe,
        newerCursor: pinned.newerCursor,
        nextCursor: next.newerCursor,
        reportedCoverage: reported,
        carriedCoverage: pinned.coveredThroughSeq,
      });
      if (step.stalled) newerLoadFailed.current = true;
      visibleUnchanged =
        threadWindowMessages(next.snapshot.messages, next.newerCursor).length === visibleBefore;
      pinnedAroundRef.current = {
        ...pinned,
        newerCursor: next.newerCursor,
        coveredThroughSeq: step.coverage,
        probeSeq: step.probe,
      };
      commitSnap(next.snapshot);
      if (next.newerCursor == null) {
        joinPinnedAfterLayout.current = pinnedScrollMetrics.current.content;
      }
    } catch (err) {
      if (epoch !== historyEpoch.current || pinnedAroundRef.current !== pinned) return;
      newerLoadFailed.current = true;
      setError(errorText(err, t("Could not open message")));
    } finally {
      loadingNewerContent.current = false;
      setLoadingNewer(false);
      if (visibleUnchanged) loadNewerNearEnd();
    }
  }

  function showLatest() {
    const pinned = pinnedAroundRef.current;
    pinnedAroundRef.current = null;
    joinPinnedAfterLayout.current = null;
    jumpScrollTarget.current = null;
    jumpAnchor.current.release();
    expandedHistoryThread.current = null;
    // The live list mounts at the latest message.
    scrollBehavior.current.jumpToLatest();
    // Clearing the pinned refs must render even when the snapshot and scroll flags are unchanged.
    setThreadScrollState(scrollBehavior.current.state());
    commitSnap(
      snapRef.current && pinned
        ? leaveThreadWindow(snapRef.current, pinned.newerCursor)
        : snapRef.current,
    );
  }

  async function loadOlderMessages() {
    if ((!botId && !groupId) || snap?.olderCursor == null || loadingOlder) return;
    loadingOlderContent.current = true;
    setLoadingOlder(true);
    const epoch = historyEpoch.current;
    const pinned = pinnedAroundRef.current;
    const requestCursor = snapRef.current?.cursor ?? -1;
    try {
      const page = await rpc<MobileMessagePage>("threads/messages", {
        ...(groupId ? { groupId } : { botId: botId! }),
        before: snap.olderCursor,
        includePeerReceipts: true,
      });
      if (epoch !== historyEpoch.current || pinnedAroundRef.current !== pinned) {
        loadingOlderContent.current = false;
        return;
      }
      const previous = snapRef.current;
      const next = prependMobileMessagePage(previous, page, requestCursor);
      if (previous?.olderCursor != null && next !== previous)
        expandedHistoryThread.current = page.threadId;
      else loadingOlderContent.current = false;
      commitSnap(next);
    } catch (err) {
      loadingOlderContent.current = false;
      setError(errorText(err, t("Could not load earlier messages")));
    } finally {
      setLoadingOlder(false);
    }
  }

  const markReadIfVisible = useCallback(() => {
    if (readOnly || AppState.currentState !== "active" || !navigation.isFocused()) return;
    const target = groupId ?? botId;
    if (!target || readVisibleTarget.current === target) return;
    readVisibleTarget.current = target;
    if (activeThreadId.current) {
      void dismissThreadNotifications({ threadId: activeThreadId.current }).catch(() => undefined);
    }
    if (groupId) {
      void rpc("threads/markRead", { groupId }).catch(() => {
        if (readVisibleTarget.current === target) readVisibleTarget.current = null;
      });
      return;
    }
    void rpc("threads/markRead", { botId: botId! }).catch(() => {
      if (readVisibleTarget.current === target) readVisibleTarget.current = null;
    });
  }, [botId, groupId, navigation, readOnly]);

  useEffect(() => {
    if (!notificationThreadId || AppState.currentState !== "active" || !navigation.isFocused())
      return;
    void setOpenNotificationThread({ botId, threadId: notificationThreadId }).catch(
      () => undefined,
    );
    void dismissThreadNotifications({ threadId: notificationThreadId }).catch(() => undefined);
  }, [botId, navigation, notificationThreadId]);

  // Cancel delayed setup only when leaving this bot's thread (unmount or botId
  // change). Blur alone is not leave — settings/computer push must keep the timer.
  useEffect(() => {
    if (!botId) return;
    return () => {
      cancelFocusPrompt(botId);
    };
  }, [botId]);

  // Covers returning from a pushed screen; the AppState listener covers returning from background.
  useFocusEffect(
    useCallback(() => {
      if (botId && !readOnly) {
        focusPromptThreadActive(botId);
        void saveLastBotId(botId).catch(() => undefined);
      } else {
        // Group thread focus: prior bot screen may stay mounted, so clear any delayed setup.
        cancelFocusPrompt();
      }
      void refreshMentionBots();
      setMentionConnectionsRevision((revision) => revision + 1);
      if (!botId || snapRef.current?.botId === botId) markReadIfVisible();
      if (!readOnly) speakFinishedReplyRef.current();
    }, [botId, readOnly, markReadIfVisible, refreshMentionBots]),
  );

  useFocusEffect(
    useCallback(() => {
      if (!botId || !latestModelGuidance) return;
      const abort = new AbortController();
      void rpc<MobileMe>("me", {}, { signal: abort.signal })
        .then((me) => {
          if (!abort.signal.aborted && me.userId === ownerUserId)
            setModelConnection({
              scope: modelScope,
              connected: !me.needsModel && !me.defaultModelUnavailable,
            });
        })
        .catch(() => undefined);
      return () => abort.abort();
    }, [botId, latestModelGuidance, modelScope, ownerUserId]),
  );

  // Kept apart from the effect above: its callbacks change with every streamed message, and
  // each re-run would close and reopen the thread, restarting the Android notification poller.
  useFocusEffect(
    useCallback(() => {
      if (AppState.currentState === "active" && notificationThreadId) {
        void setOpenNotificationThread({
          botId,
          threadId: notificationThreadId,
        }).catch(() => undefined);
      }
      return () => {
        void setOpenNotificationThread(null).catch(() => undefined);
      };
    }, [botId, notificationThreadId]),
  );

  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        if (!navigation.isFocused() || !notificationThreadId) return;
        void setOpenNotificationThread({
          botId,
          threadId: notificationThreadId,
        }).catch(() => undefined);
        markReadIfVisible();
        return;
      }
      void setOpenNotificationThread(null).catch(() => undefined);
    });
    return () => appState.remove();
  }, [botId, markReadIfVisible, navigation, notificationThreadId]);

  useEffect(() => {
    if (!botId && !groupId) return;
    // Invalidate pending history loads while retaining pages already loaded for this chat.
    historyEpoch.current += 1;
    const abort = new AbortController();
    const subscriptionGeneration = ++liveSubscriptionGeneration.current;
    const sessionGeneration = currentSessionGeneration();
    const selectionGeneration = currentSpaceSelectionGeneration();
    liveSubscribed.current = false;
    showSavedThread(abort.signal);
    void (async () => {
      // Pending search jumps load the around-page separately; avoid replacing it with latest.
      const next = messageId
        ? await rpc<MobileSnapshot>("threads/get", {
            ...(groupId ? { groupId } : { botId: botId!, includeWaitingQuestions: true }),
            includeRunActivity: true,
          }).catch((err: unknown) => {
            setError(errorText(err));
            return null;
          })
        : await refresh().catch((err: unknown) => {
            setError(errorText(err));
            return null;
          });
      if (abort.signal.aborted || readOnly) return;
      if (next && botId) markReadIfVisible();
      let cursor = next?.cursor ?? -1;
      let memberGrant = next?.memberGrant;
      let retryMs = 250;
      while (
        !abort.signal.aborted &&
        sessionGeneration === currentSessionGeneration() &&
        selectionGeneration === currentSpaceSelectionGeneration() &&
        liveSubscriptionGeneration.current === subscriptionGeneration
      ) {
        memberGrant ??= snapRef.current?.memberGrant;
        let denied = false;
        try {
          liveSubscribed.current = true;
          refreshDelegatedApprovals.current();
          const outcome = await subscribeThread(
            {
              ...(groupId ? { groupId } : { botId: botId!, memberGrant }),
              includeRunActivity: true,
            },
            cursor,
            (event) => {
              if (
                abort.signal.aborted ||
                sessionGeneration !== currentSessionGeneration() ||
                selectionGeneration !== currentSpaceSelectionGeneration() ||
                liveSubscriptionGeneration.current !== subscriptionGeneration ||
                activeBotId.current !== botId ||
                activeGroupId.current !== groupId ||
                (event.threadId &&
                  snapRef.current?.threadId &&
                  event.threadId !== snapRef.current.threadId &&
                  !(
                    (event.type === "thread.meta" &&
                      (event.payload?.memoryCleanupUnconfirmed === true ||
                        typeof event.payload?.memoryCleanupPending === "boolean")) ||
                    (event.type === "thread.cleared" && event.seq !== undefined)
                  ))
              )
                return;
              if (botId && !groupId) notifyPageSave(botId, event);
              replyEventObserver.current(event);
              if (event.type === "thread.message.updated") refreshDelegatedApprovals.current();
              cursor = Math.max(cursor, event.seq ?? -1);
              retryMs = 250;
              if (
                event.threadId &&
                snapRef.current?.threadId !== event.threadId &&
                ((event.type === "thread.meta" &&
                  (event.payload?.memoryCleanupUnconfirmed === true ||
                    typeof event.payload?.memoryCleanupPending === "boolean")) ||
                  (event.type === "thread.cleared" && event.seq !== undefined))
              ) {
                const entry = pendingMemoryCleanupEvents.current.get(event.threadId);
                const previous =
                  entry?.owner === memoryCleanupOwnerRef.current &&
                  (entry.subscription === undefined ||
                    entry.subscription === subscriptionGeneration)
                    ? entry
                    : undefined;
                const clearEventSeq =
                  event.type === "thread.cleared"
                    ? Math.max(event.seq!, previous?.clearEventSeq ?? -1)
                    : previous?.clearEventSeq;
                const cleanup = observeMemoryCleanup(
                  {
                    memoryCleanupCursor: previous?.seq ?? -1,
                    ...(previous?.unconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
                    ...(typeof previous?.pending === "boolean"
                      ? { memoryCleanupPending: previous.pending }
                      : {}),
                  },
                  {
                    ...event.payload,
                    ...(event.type === "thread.cleared"
                      ? { memoryCleanupPending: event.payload?.memoryCleanupPending === true }
                      : {}),
                  },
                  event.seq ?? -1,
                );
                pendingMemoryCleanupEvents.current.set(event.threadId, {
                  seq: cleanup.memoryCleanupCursor,
                  owner: memoryCleanupOwnerRef.current,
                  ...(previous && previous.subscription === undefined
                    ? {}
                    : { subscription: subscriptionGeneration }),
                  ...(clearEventSeq !== undefined
                    ? {
                        clearEventSeq,
                        cancelledRunIds: [
                          ...new Set([
                            ...(previous?.cancelledRunIds ?? []),
                            ...(event.type === "thread.cleared"
                              ? (threadClearCancelledRunIds(event.payload) ?? [])
                              : []),
                          ]),
                        ],
                      }
                    : {}),
                  ...(cleanup.memoryCleanupUnconfirmed ? { unconfirmed: true } : {}),
                  ...(typeof cleanup.memoryCleanupPending === "boolean"
                    ? { pending: cleanup.memoryCleanupPending }
                    : {}),
                });
                return;
              }
              if (
                event.type === "thread.progress" ||
                event.type === "agent.tool.called" ||
                event.type === "agent.tool.completed" ||
                event.type === "thread.message.created" ||
                event.type === "thread.message.updated" ||
                event.type === "group.handoff" ||
                event.type === "thread.message.reaction" ||
                event.type === "thread.subagent" ||
                event.type === "thread.cloud_agent" ||
                (event.type === "thread.meta" &&
                  (event.payload?.memoryCleanupUnconfirmed === true ||
                    Array.isArray(event.payload?.cancelledActions) ||
                    typeof event.payload?.memoryCleanupPending === "boolean")) ||
                event.type === "thread.cleared" ||
                event.type === "run.waiting_input" ||
                event.type === "run.waiting_limit" ||
                event.type === "run.queued" ||
                event.type === "run.started" ||
                event.type === "run.activity" ||
                event.type === "computer.takeover.requested" ||
                event.type === "computer.takeover.released" ||
                isRunTerminalEvent(event)
              ) {
                if (event.type === "thread.cleared" && event.seq === undefined) {
                  expandedHistoryThread.current = null;
                  pinnedAroundRef.current = null;
                  jumpScrollTarget.current = null;
                  jumpAnchor.current.release();
                  historyEpoch.current += 1;
                }
                commitSnap(applyMobileThreadEvent(snapRef.current, event), {
                  clearEventSeq: event.type === "thread.cleared" ? event.seq : undefined,
                  memoryCleanupSettledAt:
                    event.payload?.memoryCleanupPending === false ? event.seq : undefined,
                });
              }
              if (event.type === "bot.updated") {
                void refreshMentionBots();
              }
              if (
                (event.type === "thread.message.created" || event.type === "group.handoff") &&
                event.payload?.role === "bot"
              ) {
                readVisibleTarget.current = null;
                markReadIfVisible();
              }
              if (isRunTerminalEvent(event)) {
                void refreshMentionBots();
                if (!jumpScrollTarget.current && !expandedHistoryThread.current) {
                  void refresh().catch(() => undefined);
                }
              }
            },
            abort.signal,
            () => refreshDelegatedApprovals.current(),
          );
          denied = outcome === "denied";
        } catch {
          // Transport errors resume from the last event with the original grant.
        } finally {
          if (liveSubscriptionGeneration.current === subscriptionGeneration) {
            liveSubscribed.current = false;
          }
        }
        if (
          abort.signal.aborted ||
          sessionGeneration !== currentSessionGeneration() ||
          selectionGeneration !== currentSpaceSelectionGeneration() ||
          liveSubscriptionGeneration.current !== subscriptionGeneration
        )
          break;
        if (denied && (memberGrant || (!groupId && next?.botId))) {
          commitSnap(null);
          router.replace("/");
          break;
        }
        if (!memberGrant && !jumpScrollTarget.current && !expandedHistoryThread.current) {
          await refresh().catch(() => undefined);
        }
        await abortableDelay(retryMs, abort.signal);
        retryMs = Math.min(retryMs * 2, 5_000);
      }
    })();
    return () => {
      abort.abort();
    };
  }, [botId, groupId, readOnly, markReadIfVisible, refreshMentionBots, sessionEpoch, spaceEpoch]);

  useEffect(() => () => pendingSave.current?.(), [botId, groupId]);

  // Save the latest messages of the live chat (not a jump or loaded history) once updates settle.
  useEffect(() => {
    if (
      !snap ||
      snap.memberGrant ||
      showingSaved ||
      jumpScrollTarget.current ||
      pinnedAroundRef.current ||
      expandedHistoryThread.current
    )
      return;
    const target = savedChatTarget({ botId, groupId });
    const latest = snapRef.current;
    if (!latest || savedChatTarget(latest) !== target) return;
    const origin = snapshotOrigin.current;
    if (!origin) return;
    const write = () => writeSavedThread(origin, target, latest);
    pendingSave.current = write;
    const timer = setTimeout(() => {
      pendingSave.current?.();
      pendingSave.current = null;
    }, 600);
    return () => clearTimeout(timer);
  }, [snap, showingSaved, botId, groupId]);

  useEffect(() => {
    if (!botId && !groupId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshDelay = () =>
      threadRefreshDelayMs(snap?.run?.status, { liveSubscribed: liveSubscribed.current });
    const tick = async () => {
      if (
        AppState.currentState === "active" &&
        navigation.isFocused() &&
        !jumpScrollTarget.current &&
        !expandedHistoryThread.current
      ) {
        await refresh().catch(() => undefined);
      }
      if (!cancelled) {
        timer = setTimeout(() => void tick(), refreshDelay());
      }
    };
    timer = setTimeout(() => void tick(), refreshDelay());
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [botId, groupId, navigation, snap?.run?.status]);

  useEffect(() => {
    if (!botId && !groupId) return;
    // A conversation hit is the thread itself: stay on the live tail, not an older page.
    if (!messageId) {
      const pinned = pinnedAroundRef.current != null || jumpScrollTarget.current != null;
      jumpAnchor.current.release();
      jumpScrollTarget.current = null;
      pinnedAroundRef.current = null;
      if (pinned) {
        expandedHistoryThread.current = null;
        setThreadScrollState(scrollBehavior.current.state());
        commitSnap(snapRef.current);
      }
      return;
    }
    jumpAnchor.current.begin(messageId);
    void applyMessageJump(groupId ? { groupId, messageId } : { botId: botId!, messageId }).catch(
      (err) => {
        setError(errorText(err, t("Could not open message")));
      },
    );
  }, [botId, groupId, messageId, sessionEpoch]);

  useEffect(() => {
    attachmentPicks.current = { sequence: 0 };
    setAttachmentDraft(({ pending }) => ({ pending: attachmentsForThread(pending, threadKey) }));
    setReplyTarget(null);
    setReplyQuote(null);
    setQuoteTarget(null);
    setError(null);
  }, [threadKey]);

  function runSlashAction(action: SlashActionId) {
    if (action === "chat-settings") {
      if (inGroup && groupId) {
        router.push({ pathname: "/group-settings", params: { groupId } });
      } else if (memberChat) {
        openBotProfile();
      } else if (botId) {
        router.push({ pathname: "/bot-settings", params: { botId } });
      }
      return;
    }
    router.push({
      pathname: "/account",
      params: action === "settings-usage" ? { focus: "usage" } : undefined,
    });
  }

  async function send() {
    if (readOnly || (chain.active && !chain.target)) return;
    const initialBotTarget = botId;
    const initialGroupTarget = groupId;
    if ((!initialBotTarget && !initialGroupTarget) || sending || preparingSend.current) return;
    const originThreadKey = threadKey;
    const grant = snap?.memberGrant;
    if (!initialGroupTarget && grant !== snapRef.current?.memberGrant) return;
    const submitted = composerRef.current?.snapshot();
    if (!submitted) return;
    const submittedPage = replyPage.current;
    const attachments = attachmentsForThread(pendingAttachments, originThreadKey);
    const replyIssue = subagentReplyIssue(replyTarget, {
      attachments: attachments.length,
      mentions: submitted.mentions.length,
      skill: Boolean(submitted.skill),
    });
    if (replyIssue) {
      Alert.alert(
        t("Failed to send message"),
        replyIssue === "subagent_text_only"
          ? t("Reply to a subtask with plain text only.")
          : t("This subtask is no longer accepting replies."),
      );
      return;
    }
    const plan = resolveComposerSendPlan({
      text: submitted.promptText,
      mentions: submitted.mentions,
      hasAttachments: attachments.length > 0,
    });
    if (plan.isNoOp) return;
    const typedSwitch =
      initialBotTarget && attachments.length === 0 && !replyableSubagent(replyTarget)
        ? findSwitchTarget(plan.trimmed, mentionBotsRef.current)
        : undefined;
    if (typedSwitch && typedSwitch.id !== initialBotTarget) {
      openBotChat(typedSwitch, false);
      return;
    }
    preparingSend.current = true;
    try {
      await prepareUnsentSends();
    } catch (error) {
      Alert.alert(t("Failed to send message"), errorText(error));
      return;
    } finally {
      preparingSend.current = false;
    }
    if (
      !isCurrentTarget(initialBotTarget, initialGroupTarget) ||
      originThreadKey !== activeThreadKey.current ||
      grant !== snapRef.current?.memberGrant ||
      pageScope !== pageScopeKey() ||
      JSON.stringify(submitted) !== JSON.stringify(composerRef.current?.snapshot())
    )
      return;
    const reroutedToGroup = Boolean(
      plan.rerouteGroupId && plan.rerouteGroupId !== initialGroupTarget,
    );
    const groupTarget = plan.rerouteGroupId ?? initialGroupTarget;
    const botTarget = reroutedToGroup ? undefined : initialBotTarget;
    const current = snapRef.current;
    const targetMessages =
      current &&
      (groupTarget
        ? current.groupId === groupTarget
        : !current.groupId && current.botId === botTarget)
        ? current.messages
        : [];
    const fromPage: ReturnType<typeof pageReply> =
      plan.shouldSend &&
      !reroutedToGroup &&
      submittedPage?.scope === previewScope &&
      replyPage.current === submittedPage
        ? pageReply(plan.trimmed, targetMessages, submittedPage.page, replyTarget?.id)
        : { text: plan.trimmed };
    const pageCard = targetMessages.find((message) => message.id === fromPage.replyToMessageId);
    const reply =
      replyTarget ?? (reroutedToGroup || plan.trimmed === USAGE_COMMAND ? undefined : chain.target);
    let attempt: SendAttempt;
    try {
      attempt = feedback.sendAttempt({
        ...(!groupTarget && botTarget === botId && grant && { memberGrant: grant }),
        originThreadKey: originThreadKey!,
        fromSkill: submitted.skill && plan.trimmed === USAGE_COMMAND ? true : undefined,
        displayText: fromPage.text === plan.trimmed ? submitted.promptText : fromPage.text,
        replyPreview: pageCard
          ? previewMessageText(pageCard)
          : (replyQuote ?? (reply ? previewMessageText(reply) : null)),
        initialBotTarget,
        botTarget,
        groupTarget,
        reroutedToGroup,
        plan,
        attachments,
        imageHandling: submitted.imageHandling ?? "confirm",
        replyTargetId: pageCard?.id ?? reply?.id,
        replyQuote: pageCard ? null : replyQuote,
        fromPage: pageCard ? true : undefined,
        pageContext: fromPage.pageContext,
      });
    } catch (error) {
      Alert.alert(t("Failed to send message"), errorText(error));
      return;
    }
    composerRef.current?.reset();
    setImageChoice({ thread: originThreadKey, value: "confirm" });
    replyPage.current = null;
    setAttachmentDraft(({ pending }) => ({
      pending: pending.filter((attachment) => !submitted.attachmentIds.includes(attachment.id)),
    }));
    setReplyTarget(null);
    setReplyQuote(null);
    scrollAfterSend();
    await deliver(attempt);
  }

  function scrollAfterSend() {
    if (jumpScrollTarget.current || pinnedAroundRef.current) showLatest();
    performScroll(scrollBehavior.current.jumpToLatest());
    publishThreadScrollState(scrollBehavior.current.state());
  }

  async function deliver(attempt: SendAttempt, force = false) {
    if (!readOnly) await feedback.send(attempt, force);
  }

  function afterDelivered(attempt: SendAttempt) {
    const { initialBotTarget, botTarget, groupTarget, reroutedToGroup, plan } = attempt.payload;
    if (initialBotTarget) cancelFocusPrompt(initialBotTarget);
    const generation = currentSessionGeneration();
    const apiBase = currentApiBase();
    const spaceId = selectedSpaceId();
    void loadSessionToken()
      .then((token) => {
        if (
          generation === currentSessionGeneration() &&
          apiBase === currentApiBase() &&
          spaceId === selectedSpaceId()
        )
          return resumeLiveNotifications(apiBase, token, spaceId ?? "");
      })
      .catch(() => undefined);
    if (attempt.payload.originThreadKey !== activeThreadKey.current || !navigation.isFocused())
      return;
    if (reroutedToGroup && groupTarget) {
      router.push({
        pathname: "/group-thread",
        params: { groupId: groupTarget, name: plan.rerouteGroupName ?? t("Group") },
      });
      return;
    }
    if (isCurrentTarget(botTarget, groupTarget)) {
      if (jumpScrollTarget.current || pinnedAroundRef.current) showLatest();
      void refresh().catch(() => undefined);
    }
  }

  const afterDeliveredRef = useRef(afterDelivered);
  afterDeliveredRef.current = afterDelivered;
  useEffect(() => subscribeDelivered((attempt) => afterDeliveredRef.current(attempt)), []);
  useEffect(() => {
    if (snap && (snap.groupId ?? (snap.sharedChat ? snap.threadId : snap.botId)) === threadKey) {
      confirmEchoes(
        threadKey!,
        snap.messages.flatMap((message) =>
          isOwnThreadMessage(message) && message.seq !== undefined ? [message.seq] : [],
        ),
      );
    }
  }, [snap, threadKey]);

  async function stop() {
    if (readOnly) return;
    const targetBotId = botId;
    const targetGroupId = groupId;
    if ((!targetBotId && !targetGroupId) || sending) return;
    if (!targetGroupId && snap?.botId !== targetBotId) return;
    const stillCurrent = () =>
      isCurrentTarget(targetBotId, targetGroupId) &&
      snapRef.current?.threadId === snap?.threadId &&
      snapRef.current?.memberGrant === snap?.memberGrant;
    stopReplyAnnouncements();
    setSending(true);
    try {
      await rpc(
        "threads/stop",
        targetGroupId
          ? { groupId: targetGroupId }
          : { botId: targetBotId!, threadId: snap?.threadId, memberGrant: snap?.memberGrant },
      );
    } catch (err) {
      if (stillCurrent()) {
        Alert.alert(t("Failed to stop work"), errorText(err, t("Try again.")));
      }
      setSending(false);
      return;
    }
    try {
      if (stillCurrent()) await refresh();
    } catch (err) {
      if (stillCurrent()) {
        const detail = errorText(err, t("Failed to refresh"));
        setError(t("Work stopped, but the thread could not refresh: {detail}", { detail }));
      }
    } finally {
      setSending(false);
    }
  }

  const answerMessage = useCallback(
    async (
      message: MobileMessage,
      answer: string,
      username?: string,
      login?: WebsiteLoginAnswer,
    ) => {
      const targetBotId = botId;
      const targetGroupId = groupId;
      if (readOnly || (!targetBotId && !targetGroupId) || !message.runId) return;
      const target = targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! };
      const refreshTarget = () =>
        isCurrentTarget(targetBotId, targetGroupId) ? refresh() : undefined;
      try {
        await rpc("threads/answer", {
          ...target,
          runId: message.runId,
          messageId: message.id,
          answer,
          ...(username ? { username } : {}),
          ...(login ? { login } : {}),
        });
      } catch (error) {
        if (!login) throw error;
        if (
          !(await reconcileWebsiteLoginAnswer(
            message,
            async () =>
              (
                await rpc<{ messages: MobileMessage[] }>("threads/messages", {
                  ...target,
                  around: { messageId: message.id },
                })
              ).messages,
            {
              rejection: error,
              confirmed: () => {
                void refreshTarget()?.catch(() => undefined);
              },
            },
          ))
        )
          throw error;
        return;
      }
      const next = refreshTarget();
      if (login) await next?.catch(() => undefined);
      else await next;
    },
    [botId, groupId, readOnly],
  );

  const openBot = useCallback(
    (id: string, botName: string) =>
      router.push({ pathname: "/thread", params: { botId: id, name: botName } }),
    [router],
  );

  const openComputer = useCallback(
    (id: string, botName: string) => {
      const grant = snap?.memberGrant;
      if (
        memberChat &&
        (!grant || snap?.sharedChat || id !== botId || snapRef.current?.memberGrant !== grant)
      )
        return;
      router.push({
        pathname: "/computer",
        params: { botId: id, name: botName, ...(grant && { memberGrant: grant }) },
      });
    },
    [router, botId, memberChat, snap?.memberGrant, snap?.sharedChat],
  );

  const speak = useCallback(
    (message: MobileMessage) => {
      const startIndex = visibleMessages.findIndex((candidate) => candidate.id === message.id);
      const fromHere = startIndex === -1 ? [message] : visibleMessages.slice(startIndex);
      const items = fromHere.flatMap((candidate) => {
        if (candidate.role !== "bot") return [];
        const text = speakableMessageText(candidate);
        if (!text) return [];
        const speakerBotId = candidate.botId ?? botId ?? snap?.members?.[0]?.botId ?? "";
        return [
          {
            text,
            botId: speakerBotId,
            messageId: candidate.id,
            speaker: {
              name: memberName(snap?.members, speakerBotId) ?? displayName,
              color: speakerColorFor(mentionBots, snap?.members, speakerBotId),
            },
          },
        ];
      });
      if (items.length === 0) return;
      void speakQueue(items)
        .then((spoken) => {
          if (!spoken)
            Alert.alert(t("Could not speak"), t("Add a voice provider in Voice settings."), [
              { text: t("Cancel"), style: "cancel" },
              { text: t("Open Voice"), onPress: () => router.push("/voice") },
            ]);
        })
        .catch((err: unknown) =>
          Alert.alert(t("Could not speak"), errorText(err, t("Try again."))),
        );
    },
    [botId, displayName, mentionBots, snap?.members, visibleMessages],
  );

  /** A bot the caller was put through to answers ("Max here. Hi Riley."); a fresh call opens with hello. */
  function callGreeting(botName: string, callerName: string | undefined, switchedHere: boolean) {
    if (switchedHere) {
      return callerName
        ? t("{bot} here. Hi {name}.", { bot: botName, name: callerName })
        : t("{bot} here.", { bot: botName });
    }
    return callerName
      ? t("Hello {name}, {bot} here.", { name: callerName, bot: botName })
      : t("Hello, {bot} here.", { bot: botName });
  }

  /** `switchedHere`: the caller asked another bot to put them through, so this bot answers. */
  async function startVoiceCall(switchedHere = false) {
    if (!canCall) return;
    const targetBotId = botId;
    const entry = voiceCallEntry.current;
    if (!targetBotId || !entry || entry.starting) return;
    entry.starting = true;
    const { signal } = entry.controller;
    const owner = captureMobileScope();
    const current = () =>
      !signal.aborted && activeBotId.current === targetBotId && isMobileScopeCurrent(owner);
    const loadVoiceStatus = () =>
      rpc<{ configured?: boolean; ready: boolean; transcribe: boolean }>(
        "voice/status",
        {},
        { signal },
      );
    try {
      const [plan, callerName] = await Promise.all([
        resolveVoiceCallPlan({
          loadDeviceVoiceEnabled,
          dictationAvailable,
          loadVoiceStatus,
          loadBotVoice: async () =>
            current()
              ? (await rpc<MobileBot>("bots/get", { botId: targetBotId }, { signal })).voiceId
              : undefined,
        }),
        loadCallCallerName(() => rpc<MobileMe>("me", {}, { signal })),
      ]);
      if (!current()) return;
      if (plan.kind === "settings") {
        router.push("/voice");
        return;
      }
      if (plan.kind === "dictation") {
        Alert.alert(
          t("Calls need transcription"),
          t("Allow speech recognition in Settings, or connect ElevenLabs, OpenAI, or Fish Audio."),
          [
            { text: t("Not now"), style: "cancel" },
            { text: t("Open Voice"), onPress: () => router.push("/voice") },
          ],
        );
        return;
      }
      const botName = displayName ?? t("Bot");
      const startedCallId = startCall({
        botId: targetBotId,
        botName,
        botColor: mentionBots.find((bot) => bot.id === targetBotId)?.color,
        transcribe: plan.transcribe,
        greeting: callGreeting(botName, callerName, switchedHere),
        switchBot: (text) => {
          const target = findSwitchTarget(text, mentionBotsRef.current);
          if (!target || target.id === targetBotId || target.chatAccess?.kind === "member")
            return undefined;
          return { name: target.name, ring: () => openBotChat(target, true) };
        },
      });
      if (plan.kind === "device") {
        void probeProviderTranscribe(loadVoiceStatus)
          .then((enabled) => {
            if (enabled) setCallProviderTranscribe(true, startedCallId);
          })
          .catch(() => undefined);
      }
    } catch {
      if (current()) router.push("/voice");
    } finally {
      entry.starting = false;
    }
  }

  /** Opens another bot's chat in place of this one, ringing it when the switch came from a call. */
  function openBotChat(target: MobileBot, ring: boolean): void {
    if (ring) ringOnArrival(target.id);
    router.replace({ pathname: "/thread", params: { botId: target.id, name: target.name } });
  }

  useEffect(() => {
    if (!focused || !botId || (!canCall && !memberChat)) return;
    if (takeRingOnArrival(botId) && canCall) void startVoiceCall(true);
  }, [focused, botId, canCall, memberChat]);

  const attachActions: MenuAction[] = [
    { id: "library", title: t("Photo library"), image: "photo.on.rectangle" },
    { id: "camera", title: t("Camera"), image: "camera" },
    { id: "file", title: t("File"), image: "doc" },
  ];

  function attachFrom(source: string) {
    if (source === "library") void addAttachments(pickFromLibrary);
    else if (source === "camera") void addAttachments(takePhoto);
    else if (source === "file") void addAttachments(pickDocuments);
  }

  async function addAttachments(picker: () => Promise<PickResult>) {
    const targetKey = threadKey;
    if (!targetKey) return;
    const picks = attachmentPicks.current;
    const order = ++picks.sequence;
    const result = await picker().catch(() => null);
    if (activeThreadKey.current !== targetKey || picks !== attachmentPicks.current) return;
    if (result && !result.attachments.length && !result.skipped.length) return;

    // Other picks can finish while the file provider is reading this selection.
    setAttachmentDraft(({ pending, notice }) => {
      const room = Math.max(0, ATTACHMENT_MAX_COUNT - pending.length);
      const additions = result?.attachments ?? [];
      const skipped = [...(result?.skipped ?? [])];
      for (const file of additions.slice(room)) {
        skipped.push({ name: file.name, reason: `max ${ATTACHMENT_MAX_COUNT} attachments` });
      }
      const message = !result
        ? t("Could not load files")
        : skipped.length
          ? t("Skipped {items}", { items: skipped.map(formatAttachmentSkip).join(", ") })
          : null;
      // A retry can clear only the warning visible when the picker opened.
      let nextNotice = notice;
      if (message && (!notice || order > notice.order)) nextNotice = { order, message };
      if (!message && notice === attachmentNotice) nextNotice = undefined;
      return {
        pending: [
          ...pending,
          ...additions.slice(0, room).map((file) => ({ ...file, threadKey: targetKey })),
        ],
        notice: nextNotice,
      };
    });
  }

  const answerableIds = useMemo(() => answerableAskMessageIds(snap), [snap]);
  const modelPolicyRefusal =
    error === "platform_model_forbidden" ||
    feedback.unsentSends.some((attempt) => attempt.error === "platform_model_forbidden");
  const runError = snap?.run?.status === "failed" ? (snap.run.error ?? null) : null;
  useEffect(() => {
    memoryCleanupAlertBlocked.current = Boolean(
      error || runError || modelPolicyRefusal || !focused,
    );
  }, [error, runError, modelPolicyRefusal, focused]);
  useEffect(() => {
    const sameTarget = botId ? snap?.botId === botId : snap?.groupId === groupId;
    if (
      !showingSaved &&
      sameTarget &&
      snap?.memoryCleanupPending === false &&
      !snap.memoryCleanupUnconfirmed
    ) {
      const key = JSON.stringify([memoryCleanupOwner, snap.threadId]);
      if (seenMemoryCleanupNotices.current.get(key) === false)
        seenMemoryCleanupNotices.current.delete(key);
    }
    if (
      focused &&
      !error &&
      !runError &&
      !modelPolicyRefusal &&
      sameTarget &&
      (snap?.memoryCleanupUnconfirmed || snap?.memoryCleanupPending)
    ) {
      showMemoryCleanupNotice(snap.threadId, false);
    }
  }, [
    botId,
    groupId,
    focused,
    error,
    runError,
    modelPolicyRefusal,
    memoryCleanupOwner,
    showingSaved,
    snap?.botId,
    snap?.groupId,
    snap?.threadId,
    snap?.memoryCleanupUnconfirmed,
    snap?.memoryCleanupPending,
    snap?.memoryCleanupCursor,
    showMemoryCleanupNotice,
  ]);
  useSyncExternalStore(
    subscribeRejectedSessionDraft,
    rejectedSessionDraftRevision,
    rejectedSessionDraftRevision,
  );
  const rejectedDraftCapture = useRef<(() => RejectedDraftCapture | null) | null>(null);

  function verifiedDraftScope(): RejectedDraftScope | null {
    const origin = snapshotOrigin.current;
    const snapshot = snapRef.current;
    if (
      !profileScope ||
      !isMobileScopeCurrent(profileScope) ||
      !navigation.isFocused() ||
      readOnly ||
      showingSaved ||
      restoring ||
      !origin ||
      !snapshot ||
      origin.apiBase !== profileScope.apiBase ||
      origin.userId !== ownerUserId ||
      origin.sessionGeneration !== profileScope.sessionGeneration ||
      origin.selectionId !== profileScope.spaceId ||
      !isIntegrationsScopeCurrent(origin) ||
      (groupId
        ? snapshot.groupId !== groupId
        : !botId || snapshot.groupId || snapshot.botId !== botId)
    )
      return null;
    return {
      apiBase: origin.apiBase,
      userId: ownerUserId,
      spaceId: origin.spaceId,
      targetKind: groupId ? "group" : "bot",
      targetId: groupId ?? botId!,
      threadId: snapshot.threadId,
    };
  }

  function saveDraftText(text: string) {
    const scope = verifiedDraftScope();
    if (scope?.targetKind !== "bot" || scope.threadId !== snap?.threadId) return;
    const key = JSON.stringify(scope);
    if (text) threadDrafts.set(key, text);
    else threadDrafts.delete(key);
  }

  useLayoutEffect(() => {
    rejectedDraftCapture.current = () => {
      const scope = verifiedDraftScope();
      const text = composerRef.current?.editableText();
      if (
        !scope ||
        text === null ||
        text === undefined ||
        sending ||
        preparingSend.current ||
        onCall
      )
        return null;
      // Reply and chip names are editable prose after reauthentication, not restored authority.
      const quote = replyQuote ?? (replyTarget ? previewMessageText(replyTarget) : null);
      return {
        scope,
        sessionGeneration: currentSessionGeneration(),
        content: {
          imageHandling,
          text:
            quote === null
              ? text
              : `${quote
                  .split("\n")
                  .map((line) => `> ${line}`)
                  .join("\n")}\n\n${text}`,
          // These are local pre-upload bytes. Do not retain upload receipts, IDs or preview URIs.
          attachments: activePendingAttachments.map(({ name, mimeType, contentBase64 }) => ({
            name,
            mimeType,
            contentBase64,
          })),
        },
      };
    };
    return () => {
      rejectedDraftCapture.current = null;
    };
  });

  useFocusEffect(
    useCallback(
      () => registerRejectedSessionDraftCapture(() => rejectedDraftCapture.current?.() ?? null),
      [],
    ),
  );

  useLayoutEffect(() => {
    const scope = verifiedDraftScope();
    if (!scope || scope.threadId !== snap?.threadId) return;
    const text = threadDrafts.get(JSON.stringify(scope));
    if (text)
      composerRef.current?.restoreEditableTextIfEmpty(text, () => verifiedDraftScope() !== null);
    restoreRejectedSessionDraft(scope, currentSessionGeneration(), (content) => {
      const composer = composerRef.current;
      if (
        preparingSend.current ||
        !composer?.restoreEditableTextIfEmpty(content.text, () => verifiedDraftScope() !== null)
      )
        return false;
      setImageChoice({ thread: threadKey, value: content.imageHandling ?? "confirm" });
      setAttachmentDraft({
        pending: content.attachments.map((attachment) => ({
          ...attachment,
          id: newClientNonce(),
          threadKey: threadKey!,
        })),
      });
      return true;
    });
  });
  const separatorIds = useMemo(() => timeSeparatorIds(visibleMessages), [visibleMessages]);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    [],
  );
  // Group calls in reading order, then reverse for the inverted list.
  const liveItems = useMemo(() => groupVoiceChats(visibleMessages).reverse(), [visibleMessages]);
  const messagesById = useMemo(
    () =>
      new Map(
        (chain.active ? chain.messages : (snap?.messages ?? [])).map((message) => [
          message.id,
          message,
        ]),
      ),
    [snap?.messages, chain.active, chain.messages],
  );
  const pinnedTarget = pinnedAroundRef.current;
  const showPinnedPage =
    !chain.active &&
    Boolean(
      jumpScrollTarget.current ||
        (pinnedTarget &&
          ((pinnedTarget.botId && pinnedTarget.botId === botId) ||
            (pinnedTarget.groupId && pinnedTarget.groupId === groupId))),
    );
  const pinnedNewerCursor = showPinnedPage ? (pinnedTarget?.newerCursor ?? null) : null;

  function performScroll(action: ThreadScrollAction) {
    if (!action || showPinnedPage) return;
    scroll.current?.scrollToOffset({
      offset: 0,
      animated: action === "smooth" && !reducedMotion,
    });
  }

  function pinnedDistanceFromEnd(event: NativeSyntheticEvent<NativeScrollEvent>) {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    return contentSize.height - layoutMeasurement.height - contentOffset.y;
  }

  function pinnedNearEnd() {
    const { offset, viewport, content } = pinnedScrollMetrics.current;
    return viewport > 0 && content - viewport - offset <= 80;
  }

  function scrollPinnedTo(offset: number) {
    pinnedScroll.current?.scrollTo({ y: offset, animated: false });
    pinnedScrollMetrics.current.offset = offset;
    previewViewport.update({ offset });
  }

  function loadNewerNearEnd() {
    // Wait until the matched row has a real offset. Prefetching from the top
    // of the page changes the content size and lands back on an older reply.
    // A hit that is not drawn (filtered out of the transcript) must not hold
    // that wait, or newer pages never load.
    const targetId = jumpScrollTarget.current ?? pinnedAroundRef.current?.messageId;
    const targetDrawn =
      targetId != null &&
      threadWindowMessages(visibleMessages, pinnedNewerCursor).some(
        (message) => message.id === targetId,
      );
    if (jumpAnchor.current.holds() && !targetDrawn) {
      jumpAnchor.current.release();
    } else if (jumpAnchor.current.blocksPaging(targetDrawn, headerHeight + 24)) {
      return;
    }
    const { offset, viewport, content } = pinnedScrollMetrics.current;
    // Fetch the next page while a screen of this one is still left to read; a page shorter
    // than the screen never scrolls, so layout and content changes check too.
    if (viewport > 0 && content - viewport - offset < viewport) void loadNewerMessages();
  }

  function updatePinnedScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    // Once the page reaches the latest message, the end of it is the live thread.
    if (
      pinnedNewerCursor === null &&
      !jumpAnchor.current.holds() &&
      pinnedDistanceFromEnd(event) <= 80
    ) {
      showLatest();
    }
  }

  function updateUserScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    // Inverted FlatList: contentOffset.y is distance from the latest messages.
    publishThreadScrollState(
      scrollBehavior.current.onUserScroll(Math.max(0, event.nativeEvent.contentOffset.y)),
    );
  }

  const reactionGrant = snap?.memberGrant;
  async function reactToMessage(message: MobileMessage, reaction: MessageReaction) {
    if (readOnly) return;
    const targetBotId = botId;
    const targetGroupId = groupId;
    if (!targetBotId && !targetGroupId) return;
    try {
      await rpc("threads/react", {
        ...(targetGroupId
          ? { groupId: targetGroupId }
          : { botId: targetBotId!, memberGrant: reactionGrant }),
        messageId: message.id,
        reaction,
        clientNonce: newClientNonce(),
      });
    } catch (err) {
      if (
        !isCurrentTarget(targetBotId, targetGroupId) ||
        snapRef.current?.memberGrant !== reactionGrant
      )
        return;
      Alert.alert(t("Could not update reaction"), errorText(err, t("Try again.")));
    }
  }

  // Event actions read the latest committed screen state without invalidating settled rows.
  const currentRowActions: MessageRowActions = {
    stopSubagent: async (target) => {
      const current = () =>
        !readOnly &&
        isCurrentTarget(target.groupId ? undefined : target.botId, target.groupId) &&
        snapRef.current?.threadId === target.threadId &&
        !snapRef.current.memberGrant;
      if (!current()) return;
      try {
        await rpc("threads/stopSubagent", target);
      } catch (err) {
        if (current()) Alert.alert(t("Failed to stop work"), errorText(err, t("Try again.")));
      }
    },
    reply: (message) => {
      setReplyTarget(message);
      setReplyQuote(null);
    },
    quote: setQuoteTarget,
    select: setSelectableText,
    speak,
    react: (message, reaction) => void reactToMessage(message, reaction),
    answer: answerMessage,
    openBot,
    openComputer,
    previewDocumentArtifact: setDocumentArtifactPreview,
    previewImage: ({ messageId, marks, ...target }) => {
      const previewKey = newClientNonce();
      const origin = activeThreadKey.current;
      if (imagePreview)
        imagePreview.current = {
          key: previewKey,
          artifactId: target.artifactId,
          marks,
          messageId: readOnly || showingSaved || memberChat ? undefined : messageId,
          onSent: () => {
            if (activeThreadKey.current !== origin || !isCurrentTarget(botId, groupId)) return;
            scrollAfterSend();
            void refresh().catch(() => undefined);
          },
        };
      router.push({
        pathname: "/image",
        params: { ...target, ...(groupId ? { groupId } : { botId }), previewKey },
      });
    },
    jump: (messageId) => {
      chain.close();
      void applyMessageJump({ botId, groupId, messageId }).catch(() => undefined);
    },
    dismissChoice: (messageId, question) => {
      setDismissedChoiceQuestions((current) => {
        const existing = current.get(messageId);
        if (existing?.has(question)) return current;
        const next = new Map(current);
        const questions = new Set(existing);
        questions.add(question);
        next.set(messageId, questions);
        return next;
      });
    },
    layout: (messageId, y, index) => {
      const offset = jumpAnchor.current.onMessageLayout(messageId, y, index, headerHeight + 24);
      if (offset == null) return;
      scrollPinnedTo(offset);
      setHighlightedMessageId(messageId);
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
      highlightTimer.current = setTimeout(() => setHighlightedMessageId(null), 1200);
      requestAnimationFrame(() => {
        const again = jumpAnchor.current.align(headerHeight + 24);
        if (again != null) scrollPinnedTo(again);
      });
    },
  };
  const rowActionsRef = useRef(currentRowActions);
  useLayoutEffect(() => {
    rowActionsRef.current = currentRowActions;
  });
  const rowActions = useMemo<MessageRowActions>(
    () => ({
      reply: (message) => rowActionsRef.current.reply(message),
      stopSubagent: (target) => rowActionsRef.current.stopSubagent(target),
      quote: (message) => rowActionsRef.current.quote(message),
      select: (text) => rowActionsRef.current.select(text),
      speak: (message) => rowActionsRef.current.speak(message),
      react: (message, reaction) => {
        // A native reaction menu can outlive the grant under which it opened.
        if (reactionGrant === snapRef.current?.memberGrant)
          rowActionsRef.current.react(message, reaction);
      },
      answer: (message, answer, username, login) =>
        rowActionsRef.current.answer(message, answer, username, login),
      openBot: (id, name) => rowActionsRef.current.openBot(id, name),
      openComputer: (id, name) => rowActionsRef.current.openComputer(id, name),
      previewDocumentArtifact: (target) => rowActionsRef.current.previewDocumentArtifact(target),
      previewImage: (target) => rowActionsRef.current.previewImage(target),
      jump: (id) => rowActionsRef.current.jump(id),
      openChain: chain.active ? undefined : chain.open,
      dismissChoice: (id, question) => rowActionsRef.current.dismissChoice(id, question),
      layout: (id, y, index) => rowActionsRef.current.layout(id, y, index),
    }),
    [reactionGrant, chain.active, chain.open],
  );

  const renderMessageRow = useCallback(
    (message: MobileMessage, options?: { enableJump?: boolean; index?: number }) => {
      const parent = message.replyToMessageId
        ? messagesById.get(message.replyToMessageId)
        : undefined;
      const replyBotId = message.replyPreview?.botId ?? parent?.botId;
      const replyAuthor =
        (message.replyPreview?.role ?? parent?.role) === "user"
          ? (message.replyPreview?.teammate ?? parent?.teammate ?? t("You"))
          : (memberName(snap?.members, replyBotId) ??
            mentionBots.find((bot) => bot.id === replyBotId)?.name ??
            displayName ??
            t("Bot"));
      const messageReactions = reactionView.reactions.get(message.id);
      const activityBotId =
        message.role === "bot" && !isPeerReceiptBlocks(message.blocks)
          ? (message.botId ?? botId)
          : undefined;
      const activityBot = activityBotId
        ? (snap?.members?.find((member) => member.botId === activityBotId) ??
          (currentBot?.id === activityBotId ? currentBot : undefined))
        : undefined;
      const activityStatus = activityBotId
        ? (snap?.activeRuns?.find((run) => run.botId === activityBotId)?.status ??
          (snap?.run?.botId === activityBotId ? snap.run.status : currentBotStatus))
        : undefined;
      const speaker =
        !message.botId || message.botId === currentBot?.id
          ? currentBot
          : mentionBots.find(({ id }) => id === message.botId);
      return (
        <MessageRow
          showToolActivity={showToolActivity && message.role === "bot"}
          pageCards={pageCards}
          helperExpanded={!!activeHelper && message.blocks.includes(activeHelper)}
          onSelectHelper={setSelectedHelper}
          key={message.id}
          message={message}
          artifactDescriptions={storedArtifactDescriptions}
          actions={rowActions}
          botId={botId}
          memberGrant={snap?.memberGrant}
          sharedChat={snap?.sharedChat}
          bubbleBotId={botId ?? snap?.members?.[0]?.botId ?? ""}
          groupId={groupId}
          botName={
            memberName(snap?.members, message.botId) ?? speaker?.name ?? displayName ?? t("Bot")
          }
          bots={mentionBots}
          members={snap?.members}
          readOnly={readOnly}
          onCall={onCall}
          canSpeak={canSpeak(speaker?.voiceId)}
          canAnswer={!readOnly && answerableIds.has(message.id)}
          modelConnected={
            modelConnection?.scope === modelScope ? modelConnection.connected : undefined
          }
          delegatedApprovals={delegatedApprovals.get(message.id)}
          onAnswerDelegated={answerDelegated}
          highlighted={highlightedMessageId === message.id}
          separator={separatorIds.has(message.id)}
          replyAuthor={replyAuthor}
          replyFallbackText={parent ? previewMessageText(parent) : undefined}
          messageReactions={messageReactions}
          repliedBlocks={peerReplies?.byMessage.get(message.id)}
          groupReplyTimes={groupReplyTimes?.get(message.id)}
          activityBotId={activityBotId}
          activityColor={activityBot?.color}
          activityStatus={activityStatus}
          inGroup={inGroup}
          windowWidth={windowWidth}
          enableJump={options?.enableJump ?? false}
          index={options?.index ?? 0}
          isLatestBotMessage={message.id === latestBotMessageId}
        />
      );
    },
    [
      pageCards,
      showToolActivity,
      activeHelper,
      messagesById,
      peerReplies,
      groupReplyTimes,
      snap?.memberGrant,
      snap?.sharedChat,
      snap?.members,
      snap?.activeRuns,
      snap?.run,
      mentionBots,
      modelConnection,
      modelScope,
      displayName,
      reactionView.reactions,
      inGroup,
      botId,
      groupId,
      currentBot,
      currentBotStatus,
      storedArtifactDescriptions,
      rowActions,
      readOnly,
      onCall,
      canSpeak,
      answerableIds,
      delegatedApprovals,
      answerDelegated,
      highlightedMessageId,
      latestBotMessageId,
      separatorIds,
      windowWidth,
      t,
      locale,
    ],
  );
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<ThreadItem<MobileMessage>>) =>
      item.kind === "voiceChat" ? (
        <View style={messageListStyles.row}>
          {item.messages[0] && separatorIds.has(item.messages[0].id) ? (
            <TimeSeparator createdAt={item.messages[0].createdAt} />
          ) : null}
          <VoiceChatCard group={item} />
        </View>
      ) : (
        renderMessageRow(item.message)
      ),
    [renderMessageRow, separatorIds],
  );
  const listContentStyle = useMemo(
    () => ({
      paddingBottom: headerHeight + 8,
      paddingTop: readOnly ? insets.bottom + 16 : 16,
    }),
    [headerHeight, readOnly, insets.bottom],
  );

  const activeWorkFooter =
    workStatus && workLabel ? (
      <View
        accessibilityLabel={workLabel}
        accessibilityRole="text"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 40,
          marginTop: 12,
        }}
      >
        <BotAvatar
          color={workBot?.color ?? tokens.mutedForeground}
          identity={workStatus.run.botId}
          size={28}
          status={workStatus.run.status}
        />
        <WorkingIndicator label={workLabel} />
      </View>
    ) : null;
  const workingFooter = (
    <>
      {activeWorkFooter}
      {quotaWaits.map(({ id, bot, botId, label }) => (
        <View
          key={id}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 12 }}
        >
          {bot ? <BotAvatar color={bot.color} identity={botId} size={28} /> : null}
          <WorkingIndicator label={label} wrapLabel />
        </View>
      ))}
    </>
  );

  const olderBusy = chain.active ? chain.loadingOlder : loadingOlder;
  const loadEarlierControl = (chain.active ? chain.hasOlder : snap?.olderCursor != null) ? (
    <Pressable
      disabled={olderBusy}
      onPress={() => void (chain.active ? chain.loadOlder() : loadOlderMessages())}
      style={{
        alignSelf: "center",
        paddingHorizontal: 12,
        paddingVertical: 10,
      }}
    >
      <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
        {olderBusy ? t("Loading…") : t("Load earlier messages")}
      </Text>
    </Pressable>
  ) : null;

  const failedSendBubbles = feedback.unsentSends.map((attempt) => {
    const targetBot = attempt.imageInputBotId ?? attempt.payload.botTarget;
    return (
      <FailedSendBubble
        key={attempt.clientNonce}
        attempt={attempt}
        onRetry={() => void deliver(attempt, true)}
        onChooseModel={targetBot ? () => chooseModelFor(targetBot) : undefined}
        onRetryAsFile={
          readOnly
            ? undefined
            : () => {
                if (!attempt.imageInputStatus || attempt.state !== "failed") return;
                attempt.payload = { ...attempt.payload, imageHandling: "file" };
                attempt.imageInputStatus = undefined;
                attempt.imageInputBotId = undefined;
                void deliver(attempt, true);
              }
        }
        onDelete={() => feedback.discard(attempt)}
      />
    );
  });

  return (
    <KeyboardAvoidingView
      behavior="height"
      // Android lays out the screen below the opaque native navigation header.
      keyboardVerticalOffset={Platform.OS === "android" ? nativeHeaderHeight : 0}
      style={{ flex: 1, backgroundColor: tokens.background, paddingHorizontal: 20 }}
    >
      {showWork ? (
        <View style={{ paddingTop: overlayHeight }}>
          <WorkProgress key={botId} botId={botId} peers={peerReplies} />
        </View>
      ) : null}
      {error && error !== "platform_model_forbidden" ? (
        <Text style={{ color: tokens.mutedForeground, marginTop: headerHeight + 28 }}>
          {showingSaved ? t("Couldn't refresh — showing the last loaded messages.") : error}
        </Text>
      ) : null}
      <ThreadErrorNotices
        scopeKey={JSON.stringify([
          ownerUserId,
          sessionEpoch,
          profileScope?.apiBase,
          profileScope?.spaceId,
          threadKey,
          snap?.threadId,
        ])}
        sendError={modelPolicyRefusal ? "platform_model_forbidden" : null}
        run={runError && snap?.run ? { id: snap.run.id, error: runError } : null}
        style={{
          marginTop: error && error !== "platform_model_forbidden" ? 12 : headerHeight + 28,
        }}
      />
      {/* The floor keeps a tall suggestion list from sliding under the transparent header. */}
      <View style={{ flex: 1, minHeight: headerHeight, position: "relative" }}>
        {showPinnedPage ? (
          <PagePreviewViewport.Provider key={previewScope} value={previewViewport}>
            <ScrollView
              key={previewWindowKey}
              ref={pinnedScroll}
              style={{ flex: 1 }}
              contentContainerStyle={{ paddingTop: headerHeight + 8, paddingBottom: 16 }}
              maintainVisibleContentPosition={messageListPosition}
              scrollEventThrottle={16}
              onLayout={(event) => {
                pinnedScrollMetrics.current.viewport = event.nativeEvent.layout.height;
                previewViewport.update({ viewport: event.nativeEvent.layout.height });
                loadNewerNearEnd();
              }}
              onContentSizeChange={(_, height) => {
                pinnedScrollMetrics.current.content = height;
                const jumpOffset = jumpAnchor.current.onContentLayout(headerHeight + 24);
                if (jumpOffset != null) scrollPinnedTo(jumpOffset);
                const armedAt = joinPinnedAfterLayout.current;
                if (armedAt != null && height !== armedAt) {
                  joinPinnedAfterLayout.current = null;
                  if (
                    !jumpAnchor.current.holds() &&
                    pinnedAroundRef.current?.newerCursor == null &&
                    pinnedNearEnd()
                  ) {
                    showLatest();
                    return;
                  }
                }
                loadNewerNearEnd();
              }}
              onScroll={(event) => {
                if (pinnedScrollBack.current.onScroll(event.nativeEvent) && Platform.OS === "ios")
                  Keyboard.dismiss();
                const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
                pinnedScrollMetrics.current = {
                  offset: contentOffset.y,
                  viewport: layoutMeasurement.height,
                  content: contentSize.height,
                };
                previewViewport.update(pinnedScrollMetrics.current);
                loadNewerNearEnd();
              }}
              onScrollBeginDrag={(event) => {
                pinnedScrollBack.current.onDragStart(event.nativeEvent);
                newerLoadFailed.current = false;
                // A drag releases alignment, but keeps the current scroll window mounted.
                jumpAnchor.current.release();
              }}
              onScrollEndDrag={(event) => {
                pinnedScrollBack.current.onDragEnd();
                updatePinnedScroll(event);
              }}
              onMomentumScrollEnd={updatePinnedScroll}
            >
              {loadEarlierControl}
              {threadWindowMessages(visibleMessages, pinnedNewerCursor).map((message, index) =>
                renderMessageRow(message, { enableJump: true, index }),
              )}
              {pinnedNewerCursor === null ? failedSendBubbles : null}
              {pinnedNewerCursor === null ? (
                workingFooter
              ) : loadingNewer ? (
                <ActivityIndicator color={tokens.mutedForeground} style={{ marginVertical: 12 }} />
              ) : null}
            </ScrollView>
          </PagePreviewViewport.Provider>
        ) : (
          <FlatList
            key={chain.anchor ?? threadKey}
            ListEmptyComponent={
              chain.failed ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={chain.retry}
                  style={{ padding: 16, alignSelf: "center" }}
                >
                  <Text style={{ color: tokens.foreground }}>{t("Retry")}</Text>
                </Pressable>
              ) : chain.loading ? (
                <ActivityIndicator />
              ) : null
            }
            ref={scroll}
            data={liveItems}
            inverted
            keyExtractor={threadItemKey}
            // This callback tracks every row input, including reply, reaction and highlight state.
            extraData={renderMessageRow}
            style={messageListStyles.list}
            // Inverted, so the bottom padding is the visual top, clear of the transparent header.
            contentContainerStyle={listContentStyle}
            maintainVisibleContentPosition={messageListPosition}
            scrollEventThrottle={16}
            onScrollBeginDrag={(event) => {
              liveScrollBack.current.onDragStart(event.nativeEvent);
              userDragging.current = true;
            }}
            onScroll={(event) => {
              if (!chain.active && !returningToChat.current)
                liveOffset.current = event.nativeEvent.contentOffset.y;
              if (liveScrollBack.current.onScroll(event.nativeEvent) && Platform.OS === "ios")
                Keyboard.dismiss();
              if (userDragging.current) updateUserScroll(event);
            }}
            onScrollEndDrag={(event) => {
              liveScrollBack.current.onDragEnd();
              updateUserScroll(event);
              userDragging.current = false;
            }}
            onMomentumScrollEnd={updateUserScroll}
            onLayout={() => performScroll(scrollBehavior.current.onLayout())}
            onContentSizeChange={() => {
              if (loadingOlderContent.current) {
                loadingOlderContent.current = false;
                return;
              }
              const blocked = Boolean(
                jumpScrollTarget.current ||
                  (pinnedAroundRef.current &&
                    ((pinnedAroundRef.current.botId && pinnedAroundRef.current.botId === botId) ||
                      (pinnedAroundRef.current.groupId &&
                        pinnedAroundRef.current.groupId === groupId))) ||
                  expandedHistoryThread.current === snap?.threadId,
              );
              if (!chain.active && returningToChat.current) {
                returningToChat.current = false;
                scroll.current?.scrollToOffset({ offset: liveOffset.current, animated: false });
                return;
              }
              performScroll(scrollBehavior.current.onContentChanged(blocked, latestMessageId));
              publishThreadScrollState(scrollBehavior.current.state());
            }}
            ListFooterComponent={loadEarlierControl}
            ListHeaderComponent={
              <>
                {failedSendBubbles}
                {chain.active ? null : workingFooter}
              </>
            }
            renderItem={renderItem}
          />
        )}
        {showPinnedPage || threadScrollState.detached ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              threadScrollState.unread ? t("Jump to latest, new messages") : t("Jump to latest")
            }
            onPress={() => {
              if (showPinnedPage) {
                showLatest();
                return;
              }
              performScroll(scrollBehavior.current.jumpToLatest());
              publishThreadScrollState(scrollBehavior.current.state());
            }}
            style={{
              position: "absolute",
              left: "50%",
              marginLeft: -21,
              bottom: 12,
              width: 42,
              height: 42,
            }}
          >
            <GlassSurface
              shape="circle"
              style={styles.circleButton}
              fallbackStyle={{
                borderWidth: 1,
                borderColor: native.fillPressed,
                backgroundColor: native.fill,
              }}
            >
              <NativeSymbol
                ios="arrow.down"
                android="arrow-down"
                size={18}
                color={tokens.foreground}
              />
              {threadScrollState.unread ? (
                <View
                  style={{
                    position: "absolute",
                    top: 3,
                    right: 3,
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    backgroundColor: tokens.primary,
                  }}
                />
              ) : null}
            </GlassSurface>
          </Pressable>
        ) : null}
      </View>
      {/* Fades messages out under the transparent header; the alpha stop keeps the page hue. */}
      {iosAtLeast(26) ? (
        <View pointerEvents="none" style={[styles.headerFade, { height: headerHeight + 24 }]} />
      ) : null}
      {/* Shrinks (the suggestion lists scroll) so the input and Send stay above the keyboard. */}
      <View
        style={{
          display: readOnly ? "none" : "flex",
          flexShrink: 1,
          paddingBottom: keyboardVisible ? 12 : Math.max(insets.bottom + 12, 24),
        }}
      >
        {/* Fades messages out above the composer, like the header fade. */}
        <View pointerEvents="none" style={styles.composerFade} />
        {replyTarget ? (
          <GlassSurface
            style={{
              marginTop: 12,
              borderRadius: 999,
              paddingStart: 16,
              paddingEnd: 10,
              paddingVertical: 8,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
            fallbackStyle={{
              borderRadius: 14,
              borderWidth: 1,
              borderColor: tokens.border,
              backgroundColor: tokens.card,
              paddingStart: 12,
              paddingEnd: 12,
              paddingVertical: 10,
            }}
          >
            <ComposerReplyPreview
              author={
                replyableSubagent(replyTarget)?.name ??
                (replyTarget.role === "user"
                  ? (replyTarget.teammate ?? t("You"))
                  : (memberName(snap?.members, replyTarget.botId) ?? displayName ?? t("Bot")))
              }
              quote={replyQuote}
              text={previewMessageText(replyTarget)}
              attachment={replyAttachment(replyTarget.blocks)}
              threadTarget={artifactTarget}
            />
            <ReplyDismissButton
              onPress={() => {
                setReplyTarget(null);
                setReplyQuote(null);
              }}
            />
          </GlassSurface>
        ) : null}
        {attachmentNotice ? (
          <Text style={{ color: tokens.warning, marginTop: 12, fontSize: 13 }}>
            {attachmentNotice.message}
          </Text>
        ) : null}
        {activePendingAttachments.length ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 12,
            }}
          >
            {activePendingAttachments.map((attachment) => (
              <View
                key={attachment.id}
                style={{
                  maxWidth: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: tokens.border,
                  backgroundColor: tokens.card,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                }}
              >
                {attachment.previewUri ? (
                  <Image
                    source={{ uri: attachment.previewUri }}
                    style={{ width: 28, height: 28, borderRadius: 6 }}
                  />
                ) : (
                  <NativeSymbol
                    ios="paperclip"
                    android="attach"
                    size={16}
                    color={tokens.mutedForeground}
                  />
                )}
                <View style={{ maxWidth: 140, minWidth: 0, flexShrink: 1 }}>
                  <AttachmentLabel
                    name={attachment.name}
                    description={pendingAttachmentDescriptions.get(attachment.id)}
                    color={tokens.foreground}
                  />
                </View>
                <Pressable
                  accessibilityLabel={t("Remove {name}", {
                    name: `${attachment.name}${pendingAttachmentDescriptions.has(attachment.id) ? ` · ${pendingAttachmentDescriptions.get(attachment.id)}` : ""}`,
                  })}
                  onPress={() =>
                    setAttachmentDraft((draft) => ({
                      ...draft,
                      pending: draft.pending.filter((item) => item.id !== attachment.id),
                    }))
                  }
                >
                  <NativeSymbol
                    ios="xmark"
                    android="close"
                    size={14}
                    color={tokens.mutedForeground}
                  />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {templateExample ? (
          <View style={{ marginHorizontal: 16, marginBottom: 8 }}>
            <Text style={{ color: tokens.mutedForeground }}>{templateExample.text}</Text>
            <NativeActionButton
              label={t("Try example")}
              prominence="quiet"
              disabled={working || sending || onCall}
              onPress={insertTemplateExample}
            />
          </View>
        ) : null}
        {hasPendingImages ? (
          <ImageInputChoice
            value={imageHandling}
            status={imageAdmission?.key === imageAdmissionKey ? imageAdmission.status : "unknown"}
            onChange={(value) => setImageChoice({ thread: threadKey, value })}
            onChooseModel={previewModelBotId ? () => chooseModelFor(previewModelBotId) : undefined}
          />
        ) : null}
        <ThreadComposer
          imageHandling={imageHandling}
          onImageQuery={hasPendingImages ? updateImageQuery : undefined}
          onEmptied={composerEmptied}
          onDraftChange={saveDraftText}
          key={threadKey}
          ref={composerRef}
          agentSkills={
            memberChat || (botId && !currentBot)
              ? []
              : selectBotSkills(agentSkills, currentBot?.skillIds)
          }
          allowUsageCheck={Boolean(
            botId &&
              !groupId &&
              snap?.botId === botId &&
              !snap.memberGrant &&
              !snap.sharedChat &&
              !readOnly,
          )}
          composerMentionTargets={snap?.memberGrant ? [] : composerMentionTargets}
          composerPrompt={composerPrompt}
          replyTargetId={replyTarget?.id}
          replyQuote={replyQuote}
          attachmentIds={activePendingAttachments.map((attachment) => attachment.id)}
          botId={botId}
          onCall={onCall}
          working={working}
          sending={sending || (chain.active && !chain.target)}
          styles={styles}
          attachActions={attachActions}
          attachFrom={attachFrom}
          send={send}
          stop={stop}
          startVoiceCall={canCall ? startVoiceCall : undefined}
          onSlashAction={runSlashAction}
        />
      </View>
      <Modal
        visible={botActionsOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setBotActionsOpen(false)}
      >
        <View
          style={{
            flex: 1,
            justifyContent: "center",
            padding: 24,
            backgroundColor: tokens.overlay,
          }}
        >
          <Pressable
            accessibilityLabel={t("Cancel")}
            onPress={() => setBotActionsOpen(false)}
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          />
          <View
            accessibilityViewIsModal
            style={{ backgroundColor: tokens.popover, borderRadius: 24, paddingVertical: 12 }}
          >
            {botActions.map((action) => (
              <Pressable
                key={action.text}
                accessibilityRole="button"
                onPress={() => {
                  setBotActionsOpen(false);
                  action.onPress();
                }}
                style={{ minHeight: 56, justifyContent: "center", paddingHorizontal: 24 }}
              >
                <Text
                  style={{
                    color: action.destructive ? tokens.destructive : tokens.popoverForeground,
                    fontSize: 16,
                  }}
                >
                  {action.text}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </Modal>
      <SelectTextSheet text={selectableText} onClose={() => setSelectableText(null)} />
      {documentArtifactPreview && artifactTarget ? (
        <DocumentArtifactPreview
          key={JSON.stringify([
            threadKey,
            documentArtifactPreview.artifactId,
            documentArtifactPreview.mimeType,
          ])}
          threadTarget={artifactTarget}
          target={documentArtifactPreview}
          onClose={() => setDocumentArtifactPreview(null)}
        />
      ) : null}
      {quoteTarget ? (
        <QuoteSheet
          message={quoteTarget}
          onCancel={() => setQuoteTarget(null)}
          onQuote={(excerpt) => {
            setReplyTarget(quoteTarget);
            setReplyQuote(excerpt);
            setQuoteTarget(null);
          }}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}

function previewMessageText(message: MobileMessage): string {
  const helper = replyableSubagent(message);
  if (helper) return helper.task || helper.name;
  const blocks = withoutLegacyPageCardFallbacks(message.blocks);
  const text = blocks
    .flatMap((block) => {
      if (block.kind === "channel_message" && block.text) {
        return [
          `${messagingProviderLabel(block.provider, block.transport)} · ${block.fromLabel}: ${block.text}`,
        ];
      }
      if (block.kind === "text" && block.text) {
        // Bot text is Markdown; user text is already plain.
        return [message.role === "bot" ? plainTextFromMarkdown(block.text) : block.text];
      }
      return [];
    })
    .join(" ")
    .trim();
  if (text) return text;
  const page = blocks.find((block) => block.kind === "page");
  if (page) return page.title;
  const attachment = replyAttachment(blocks);
  if (attachment)
    return attachment.kind === "image" ? t("Photo") : attachment.name || t("Attachment");
  return t("Message");
}

const messageListStyles = StyleSheet.create({
  list: { flex: 1 },
  row: { marginTop: 12, width: "100%" },
});

const messageListPosition = { minIndexForVisible: 0 };

function threadItemKey(item: ThreadItem<MobileMessage>) {
  return item.kind === "voiceChat" ? item.key : item.message.id;
}
