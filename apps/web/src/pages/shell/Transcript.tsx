import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Bot,
  DelegatedApproval,
  HoldingActivity,
  HoldingListItem,
  MessageReaction,
  ThreadMessage,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import type { ComposerMention } from "@rakazo/core";
import {
  formatMessageTime,
  groupVoiceChats,
  isApprovalAskBlock,
  isPeerReceiptBlocks,
  messageAttachmentLabels,
  projectMessageReactions,
  timeSeparatorIds,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web";
import { ArrowDown, TextQuote } from "lucide-react";
import type { RefObject } from "react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ActiveBotGlyph } from "../../components/ai/CollaborationMarker";
import { Shimmer } from "../../components/ai/primitives";
import { VoiceChatCard } from "../../components/call/VoiceChatCard";
import { DelegatedApprovalCard } from "../../components/DelegatedApprovalCard";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { botAccentStyle, botThreadAccentStyle } from "../../lib/bot-accent";
import type { projectPageCards } from "../../lib/page-cards";
import { mergePeerHistory } from "../../lib/peer-history";
import type { PeerReceiptTarget } from "../../lib/peer-messages";
import { peerConversations, peerReplyStatus } from "../../lib/peer-messages";
import { quoteDraftForSelection } from "../../lib/quote-selection";
import { messageHasVisibleBlocks } from "../../lib/tool-activity-view";
import { transcriptIsNearEnd, transcriptMovedDown } from "../../lib/transcript-scroll";
import { TimeSeparator } from "./chat-context";
import { MessageHoverActions, MessageView, MessagingDeliveryLabel } from "./MessageView";
import { HoldingActivityLine } from "./on-hand";
import { continuesSingleBotGroup } from "./single-bot-message-layout";

export const Transcript = memo(function Transcript({
  paused,
  readOnly,
  loading,
  botName,
  singleBot,
  scrollRef,
  scrollRequest,
  onScrollRequestHandled,
  sentMessageSeq,
  onSentMessageScrolled,
  artifactTarget,
  messages,
  peerReplies,
  pageProjection,
  showToolActivity,
  olderCursor,
  loadingOlder,
  holdingItems,
  holdingActivity,
  onOpenHolding,
  answerableAskMessageId,
  answerableApprovalMessageIds,
  workingStatus,
  quotaWaits,
  onLoadOlder,
  onOpenBot,
  onOpenLink,
  onAnswer,
  delegatedApprovals,
  onAnswerDelegated,
  onReply,
  onQuote,
  onReact,
  onJumpToMessage,
  onOpenPeerMessages,
  selectedPeerReceiptId,
  memberName,
  peerBot,
  mentionTargets,
  onRefresh,
  onBotChanged,
  onConnectionsChanged,
  modelConnected,
  onConnectModel,
  onReviewMcp,
  onAddRoutine,
  canSpeakBot,
  speakingMessageId,
  onSpeak,
  onOpenComputer,
}: {
  paused: boolean;
  onOpenLink?: (href: string) => boolean;
  readOnly: boolean;
  loading: boolean;
  botName?: string;
  singleBot?: Pick<Bot, "id" | "color">;
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollRequest: { messageId: string; nonce: number } | null;
  onScrollRequestHandled: () => void;
  sentMessageSeq: number | null;
  onSentMessageScrolled: () => void;
  artifactTarget: ArtifactTarget;
  messages: ThreadMessage[];
  /** Replies kept outside this thread, such as those a group's senders receive in their direct chats. */
  peerReplies?: readonly ThreadMessage[];
  pageProjection: ReturnType<typeof projectPageCards<ThreadMessage>>;
  showToolActivity: boolean;
  olderCursor: number | null;
  loadingOlder: boolean;
  holdingItems?: HoldingListItem[];
  holdingActivity?: HoldingActivity[];
  onOpenHolding?: (id: string) => void;
  answerableAskMessageId: string | null;
  answerableApprovalMessageIds: ReadonlySet<string>;
  workingStatus?: { bot: GroupAvatarMember; label: string };
  quotaWaits: { id: string; bot: GroupAvatarMember; label: string }[];
  onLoadOlder: () => Promise<unknown>;
  onOpenBot: (botId: string) => void;
  onAnswer: (
    message: ThreadMessage,
    text: string,
    username?: string,
    login?: WebsiteLoginAnswer,
  ) => Promise<void>;
  delegatedApprovals: ReadonlyMap<string, DelegatedApproval[]>;
  onAnswerDelegated: (approval: DelegatedApproval, action: string) => Promise<void>;
  onReply: (message: ThreadMessage) => void;
  onQuote: (message: ThreadMessage, quote: string) => void;
  onReact: (message: ThreadMessage, reaction: MessageReaction) => Promise<void>;
  onJumpToMessage: (messageId: string) => void;
  onOpenPeerMessages: (peer: PeerReceiptTarget, trigger: HTMLButtonElement) => void;
  selectedPeerReceiptId?: string;
  memberName?: (botId: string | undefined) => string | undefined;
  peerBot: (botId: string) => { name?: string; color: string; status?: string } | undefined;
  mentionTargets: readonly ComposerMention[];
  onRefresh: () => Promise<void>;
  onBotChanged: () => Promise<void>;
  onConnectionsChanged: () => void;
  modelConnected?: boolean;
  onConnectModel?: () => void;
  onReviewMcp: (serverId?: string) => void;
  onAddRoutine: (name: string, prompt: string) => void;
  canSpeakBot: (botId?: string) => boolean;
  speakingMessageId: string | null;
  onSpeak: (message: ThreadMessage) => void;
  onOpenComputer: (botId?: string) => void;
}) {
  const { t } = useLingui();
  const artifactDescriptions = useMemo(() => messageAttachmentLabels(messages), [messages]);
  const peerStatuses = useMemo(() => {
    const byOrigin = new Map<string | undefined, ThreadMessage[]>();
    for (const message of peerReplies?.length
      ? mergePeerHistory(messages, peerReplies)
      : messages) {
      if (!isPeerReceiptBlocks(message.blocks)) continue;
      const origin = message.botId ?? singleBot?.id;
      const receipts = byOrigin.get(origin);
      if (receipts) receipts.push(message);
      else byOrigin.set(origin, [message]);
    }
    return new Map(
      [...byOrigin].map(([origin, receipts]) => [
        origin,
        new Map(
          peerConversations(receipts).map(({ peerBotId, messages }) => [
            peerBotId,
            peerReplyStatus(messages),
          ]),
        ),
      ]),
    );
  }, [messages, peerReplies, singleBot?.id]);
  const [atEnd, setAtEnd] = useState(true);
  const following = useRef(true);
  const autoScrolling = useRef(false);
  const lastScrollTop = useRef<number | null>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const autoScrollTimer = useRef<number | undefined>(undefined);
  const jumpButtonRef = useRef<HTMLButtonElement>(null);
  const messageById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const reactionView = useMemo(
    () => projectMessageReactions(pageProjection.visibleMessages),
    [pageProjection],
  );
  const items = useMemo(
    () =>
      groupVoiceChats(reactionView.visibleMessages).flatMap<
        ReturnType<typeof groupVoiceChats<ThreadMessage>>[number]
      >((item) => {
        if (item.kind === "voiceChat") return [item];
        const folded = pageProjection.pages.get(item.message.id) ?? [];
        const message = folded.length
          ? { ...item.message, blocks: [...item.message.blocks, ...folded] }
          : item.message;
        return messageHasVisibleBlocks(message.blocks, showToolActivity)
          ? [{ kind: "message" as const, message }]
          : [];
      }),
    [pageProjection, reactionView.visibleMessages, showToolActivity],
  );
  const separatorIds = timeSeparatorIds(
    items
      .flatMap((item) => (item.kind === "message" ? [item.message] : item.messages))
      .filter((message) => messageHasVisibleBlocks(message.blocks, showToolActivity)),
  );
  const displayItems = useMemo(() => {
    if (!holdingItems?.length || !holdingActivity?.length || !onOpenHolding) return items;
    const titles = new Map(holdingItems.map((item) => [item.id, item.title]));
    const eventRows = holdingActivity.slice(-24).flatMap((event) => {
      const title = titles.get(event.itemId);
      return title ? [{ kind: "holding" as const, event, title }] : [];
    });
    const eventTime = (item: (typeof items)[number] | (typeof eventRows)[number]) =>
      item.kind === "holding"
        ? item.event.at
        : item.kind === "message"
          ? item.message.createdAt
          : (item.messages[0]?.createdAt ?? "");
    // The transcript is sequenced by the server. Insert activity without sorting messages.
    let index = 0;
    return [
      ...items.flatMap((item) => {
        const start = index;
        while (index < eventRows.length && eventRows[index]!.event.at <= eventTime(item))
          index += 1;
        return [...eventRows.slice(start, index), item];
      }),
      ...eventRows.slice(index),
    ];
  }, [holdingItems, holdingActivity, items, onOpenHolding]);
  const singleChat = Boolean(singleBot);
  const threadAccent = useMemo(
    () => (singleBot ? botThreadAccentStyle(singleBot.id, singleBot.color) : undefined),
    [singleBot],
  );
  const [quoteDraft, setQuoteDraft] = useState<{
    message: ThreadMessage;
    text: string;
    range: Range;
  } | null>(null);
  const selectingWithMouse = useRef(false);

  const evaluateSelection = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setQuoteDraft(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const contentOf = (node: Node) =>
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
        "[data-quote-message-id]",
      ) ?? null;
    const startContent = contentOf(range.startContainer);
    const endContent = contentOf(range.endContainer);
    // selection.toString() serializes the whole range (a Ctrl+A transcript is
    // unbounded), so it only runs once both endpoints sit in one message.
    const draft = quoteDraftForSelection(
      {
        startContent,
        endContent,
        text: startContent && startContent === endContent ? selection.toString() : "",
      },
      messageById,
    );
    setQuoteDraft((prev) => {
      if (!draft) return null;
      // Repeat firings for an unchanged selection reuse the draft so the
      // transcript isn't re-rendered by every unrelated selection event. A
      // moved selection (e.g. keyboard-selecting a second occurrence of the
      // same text) must carry its new Range — the pill anchors to it.
      if (
        prev &&
        prev.message === draft.message &&
        prev.text === draft.text &&
        prev.range.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
        prev.range.compareBoundaryPoints(Range.END_TO_END, range) === 0
      ) {
        return prev;
      }
      return { ...draft, range };
    });
  }, [messageById]);

  // Keyboard and assistive-tech selections never reach a mouseup, so the pill
  // lifecycle listens on selectionchange; the mouse flag keeps it hidden while
  // a drag is still in flight.
  useEffect(() => {
    if (paused || readOnly) {
      setQuoteDraft(null);
      return;
    }
    const onMouseDown = (event: MouseEvent) => {
      selectingWithMouse.current = true;
      if ((event.target as Element | null)?.closest?.("[data-quote-selection]")) return;
      setQuoteDraft(null);
    };
    const onMouseUp = () => {
      selectingWithMouse.current = false;
      evaluateSelection();
    };
    const onSelectionChange = () => {
      if (!selectingWithMouse.current) evaluateSelection();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQuoteDraft(null);
    };
    // A drag that ends outside the window never fires document mouseup; reset
    // the flag on blur so keyboard selections keep working afterwards.
    const onWindowBlur = () => {
      selectingWithMouse.current = false;
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("mouseup", onMouseUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("mouseup", onMouseUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [evaluateSelection, paused, readOnly]);
  const snapToEnd = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    following.current = true;
    autoScrolling.current = false;
    setAtEnd(true);
    element.scrollTo({ top: element.scrollHeight, behavior: "auto" });
  }, [scrollRef]);

  const jumpToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    following.current = true;
    autoScrolling.current = !reducedMotion;
    setAtEnd(true);
    element.scrollTo({
      top: element.scrollHeight,
      behavior: reducedMotion ? "auto" : "smooth",
    });
    window.clearTimeout(autoScrollTimer.current);
    // Fallback only: onScroll clears autoScrolling once near-end is reached.
    autoScrollTimer.current = window.setTimeout(
      () => {
        autoScrolling.current = false;
      },
      reducedMotion ? 0 : 2_000,
    );
  }, [scrollRef]);

  const scrolledJump = useRef<number | null>(null);
  const jumpScrolling = useRef(false);
  const jumpScrollTimer = useRef<number | undefined>(undefined);
  const endJumpScroll = useCallback(() => {
    jumpScrolling.current = false;
    window.clearTimeout(jumpScrollTimer.current);
    scrollRef.current?.removeEventListener("scrollend", endJumpScroll);
  }, [scrollRef]);
  // A jump scroll must win over follow-the-tail: unfollow inside the commit
  // that mounts the row so a live commit cannot cancel the animation, keep
  // retrying while the pinned window is still rendering, and suppress the
  // near-end follow re-arm only for the jump's own scroll events — scrollend
  // (or user input interrupting it, which also fires scrollend) ends the
  // suppression, with the timeout as fallback when no scroll happens.
  useLayoutEffect(() => {
    if (paused || !scrollRequest || scrolledJump.current === scrollRequest.nonce) return;
    const element = scrollRef.current;
    const visualId =
      pageProjection.foldedInto.get(scrollRequest.messageId) ?? scrollRequest.messageId;
    const row = element?.querySelector(`[data-message-id="${CSS.escape(visualId)}"]`);
    if (!element || !row) return;
    scrolledJump.current = scrollRequest.nonce;
    following.current = false;
    autoScrolling.current = false;
    jumpScrolling.current = true;
    element.addEventListener("scrollend", endJumpScroll, { once: true });
    window.clearTimeout(jumpScrollTimer.current);
    jumpScrollTimer.current = window.setTimeout(endJumpScroll, 2_000);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Center synchronously so streamed layout updates cannot interrupt the jump.
    row.scrollIntoView({ behavior: "auto", block: "center" });
    row.animate(
      reducedMotion
        ? [{ backgroundColor: "var(--muted)" }, { backgroundColor: "var(--muted)" }]
        : [
            { backgroundColor: "transparent" },
            { backgroundColor: "var(--muted)" },
            { backgroundColor: "transparent" },
          ],
      { duration: 1200 },
    );
    onScrollRequestHandled();
  }, [pageProjection, paused, scrollRequest, scrollRef, endJumpScroll, onScrollRequestHandled]);

  useLayoutEffect(() => {
    if (paused) {
      following.current = false;
      return;
    }
    // The receipt and the visible message can arrive in either order.
    if (
      sentMessageSeq !== null &&
      messages.some((message) => message.role === "user" && message.seq === sentMessageSeq)
    ) {
      endJumpScroll();
      snapToEnd();
      onSentMessageScrolled();
    } else if (following.current) {
      snapToEnd();
    }
  }, [
    messages,
    holdingActivity,
    workingStatus?.label,
    snapToEnd,
    paused,
    sentMessageSeq,
    onSentMessageScrolled,
    endJumpScroll,
  ]);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const column = columnRef.current;
    if (paused || !viewport || !column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (following.current && !jumpScrolling.current && !autoScrolling.current) snapToEnd();
    });
    observer.observe(viewport);
    observer.observe(column);
    return () => observer.disconnect();
  }, [paused, scrollRef, snapToEnd]);

  useLayoutEffect(() => {
    const button = jumpButtonRef.current;
    if (atEnd && button && document.activeElement === button) {
      button.blur();
    }
  }, [atEnd]);

  const loadOlder = useCallback(() => {
    const wasFollowing = following.current;
    // Prepend must not race the messages-driven snap-to-end follow path.
    following.current = false;
    autoScrolling.current = false;
    return onLoadOlder().catch((error) => {
      const element = scrollRef.current;
      if (wasFollowing && element && transcriptIsNearEnd(element)) {
        following.current = true;
        setAtEnd(true);
      }
      throw error;
    });
  }, [onLoadOlder, scrollRef]);

  useEffect(
    () => () => {
      window.clearTimeout(autoScrollTimer.current);
      window.clearTimeout(jumpScrollTimer.current);
    },
    [],
  );

  return (
    <div className="relative flex min-h-0 flex-1">
      {loading ? (
        <div
          role="status"
          data-testid="thread-loading"
          className="pointer-events-none absolute inset-0 grid place-items-center text-sm"
        >
          <Shimmer>{t`Loading…`}</Shimmer>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        data-testid="transcript"
        onPointerDown={(event) => {
          lastScrollTop.current = event.currentTarget.scrollTop;
          autoScrolling.current = false;
        }}
        onTouchStart={(event) => {
          lastScrollTop.current = event.currentTarget.scrollTop;
          autoScrolling.current = false;
        }}
        onWheel={(event) => {
          if (event.deltaY < 0) {
            lastScrollTop.current = event.currentTarget.scrollTop;
            autoScrolling.current = false;
            following.current = false;
          }
        }}
        onScroll={(event) => {
          const scrolledDown = transcriptMovedDown(
            lastScrollTop.current,
            event.currentTarget.scrollTop,
          );
          lastScrollTop.current = event.currentTarget.scrollTop;
          const nearEnd = transcriptIsNearEnd(event.currentTarget);
          setAtEnd(nearEnd);
          // A jump scroll owns the viewport until its animation settles; its
          // own near-end crossings must not re-arm tail-following.
          if (jumpScrolling.current) return;
          if (nearEnd) {
            if (scrolledDown) following.current = true;
            if (autoScrolling.current) {
              autoScrolling.current = false;
              window.clearTimeout(autoScrollTimer.current);
            }
          } else if (!autoScrolling.current) {
            following.current = false;
          }
        }}
        className="conversation-gutter rk-scroll @container/chat min-h-0 flex-1 overflow-y-auto pt-7 pb-2"
      >
        <div
          ref={columnRef}
          data-testid="conversation-column"
          data-single-bot-thread={singleBot ? "" : undefined}
          data-bot-accent={singleBot ? "" : undefined}
          data-colored-user-bubble={threadAccent ? "" : undefined}
          style={
            threadAccent ?? (singleBot ? botAccentStyle(singleBot.id, singleBot.color) : undefined)
          }
          className="conversation-column flex flex-col"
        >
          {olderCursor != null ? (
            <button
              type="button"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
              className="mb-6 h-[30px] self-center rounded-full border border-border bg-card px-3 text-[13px] text-fg2 hover:bg-accent disabled:opacity-50"
            >
              {loadingOlder ? t`Loading…` : t`Load earlier messages`}
            </button>
          ) : null}
          {displayItems.map((item, index) => {
            const hasPreviousRow = index > 0 || olderCursor != null;
            const separatedSpace = hasPreviousRow ? "mt-6" : undefined;
            if (item.kind === "holding") {
              return (
                <div key={item.event.id} className="ms-10 mt-2.5">
                  <HoldingActivityLine
                    event={item.event}
                    title={item.title}
                    onOpen={() => onOpenHolding?.(item.event.itemId)}
                  />
                </div>
              );
            }
            if (item.kind === "voiceChat") {
              return (
                <div key={item.key} className={separatedSpace}>
                  {item.messages[0] && separatorIds.has(item.messages[0].id) ? (
                    <TimeSeparator
                      createdAt={item.messages[0].createdAt}
                      locale={i18n.locale || "en"}
                      className="mt-0 mb-6"
                    />
                  ) : null}
                  <div className="ms-10">
                    <VoiceChatCard group={item} revealMessageId={scrollRequest?.messageId} />
                  </div>
                </div>
              );
            }
            const { message } = item;
            const previous = displayItems[index - 1];
            const next = displayItems[index + 1];
            const continues =
              !message.blocks.some((block) => block.kind === "text" && block.ownerNotice) &&
              continuesSingleBotGroup(
                previous?.kind === "message" ? previous.message : undefined,
                message,
                singleBot?.id,
                separatorIds,
              );
            const userContinues =
              singleBot && message.role === "user" && next?.kind === "message"
                ? continuesSingleBotGroup(message, next.message, singleBot.id, separatorIds)
                : false;
            const peerReceipt = isPeerReceiptBlocks(message.blocks);
            const alignedBot = message.role === "bot" && !peerReceipt;
            const hasSeparator = separatorIds.has(message.id);
            const messageReactions = reactionView.reactions.get(message.id);
            return (
              <Fragment key={message.id}>
                {hasSeparator ? (
                  <TimeSeparator
                    createdAt={message.createdAt}
                    locale={i18n.locale || "en"}
                    className={cn(hasPreviousRow ? "mt-6" : "mt-0", "mb-6")}
                  />
                ) : null}
                <div
                  data-message-id={message.id}
                  className={cn(
                    peerReceipt ? "relative py-0.5" : "group/message relative hover:z-20",
                    !hasSeparator && (continues ? "mt-2.5" : separatedSpace),
                  )}
                >
                  <div
                    className={
                      peerReceipt
                        ? undefined
                        : `relative flex ${message.role === "user" ? "justify-end" : "justify-start"}`
                    }
                  >
                    <div
                      data-testid={peerReceipt ? undefined : "message-bubble-frame"}
                      className={
                        peerReceipt
                          ? undefined
                          : cn(
                              "relative min-w-0",
                              alignedBot
                                ? "w-full @min-[800px]/chat:@max-[960px]/chat:[@media(hover:hover)_and_(pointer:fine)]:max-w-[88%]"
                                : message.role === "user"
                                  ? "w-fit max-w-[85%]"
                                  : message.blocks.some(
                                        (block) => block.kind === "page" || block.kind === "image",
                                      )
                                    ? "w-full max-w-[88%]"
                                    : "w-fit max-w-[88%]",
                            )
                      }
                    >
                      <MessageView
                        pageUpdated={(block) => pageProjection.isSuperseded(message.id, block)}
                        artifactDescriptions={artifactDescriptions}
                        artifactTarget={artifactTarget}
                        message={message}
                        readOnly={readOnly}
                        singleBot={peerReceipt ? undefined : singleBot}
                        hasBotThreadAccent={Boolean(threadAccent)}
                        userContinues={userContinues}
                        canAnswer={
                          !readOnly &&
                          (message.blocks.some(isApprovalAskBlock)
                            ? answerableApprovalMessageIds.has(message.id)
                            : message.id === answerableAskMessageId)
                        }
                        onOpenBot={onOpenBot}
                        onOpenLink={onOpenLink}
                        onOpenPeerMessages={onOpenPeerMessages}
                        selectedPeerReceiptId={selectedPeerReceiptId}
                        peerStatuses={peerStatuses.get(message.botId ?? singleBot?.id)}
                        onAnswer={onAnswer}
                        speakerName={
                          peerReceipt || continues
                            ? undefined
                            : message.role === "bot"
                              ? (memberName?.(message.botId) ??
                                (message.botId ? peerBot(message.botId)?.name : undefined) ??
                                botName ??
                                t`Bot`)
                              : undefined
                        }
                        memberName={memberName}
                        peerBot={peerBot}
                        mentionTargets={mentionTargets}
                        replyParent={
                          message.replyToMessageId
                            ? messageById.get(message.replyToMessageId)
                            : undefined
                        }
                        onJumpToMessage={onJumpToMessage}
                        onRefresh={onRefresh}
                        onBotChanged={onBotChanged}
                        onConnectionsChanged={onConnectionsChanged}
                        modelConnected={modelConnected}
                        onConnectModel={onConnectModel}
                        onReviewMcp={onReviewMcp}
                        onAddRoutine={onAddRoutine}
                        voiceReady={
                          !readOnly &&
                          (speakingMessageId === message.id || canSpeakBot(message.botId))
                        }
                        speaking={speakingMessageId === message.id}
                        onSpeak={() => onSpeak(message)}
                        onOpenComputer={onOpenComputer}
                        showToolActivity={showToolActivity}
                        hoverActions={
                          peerReceipt || readOnly ? undefined : (
                            <MessageHoverActions
                              message={message}
                              compact={singleChat}
                              side={message.role === "user" ? "start" : "end"}
                              onReply={onReply}
                              onReact={onReact}
                            />
                          )
                        }
                      />
                      {message.messagingDelivery ? (
                        <MessagingDeliveryLabel
                          delivery={message.messagingDelivery}
                          singleChat={singleChat}
                        />
                      ) : null}
                      {delegatedApprovals.get(message.id)?.map((approval) => (
                        <div
                          key={approval.effectId}
                          className={alignedBot ? "ms-10 mt-2.5" : undefined}
                        >
                          <DelegatedApprovalCard
                            approval={approval}
                            onAnswer={onAnswerDelegated}
                            onOpenBot={onOpenBot}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                  {!peerReceipt && message.role !== "bot" && !message.id.startsWith("progress:") ? (
                    <time
                      dateTime={message.createdAt}
                      data-testid="message-hover-time"
                      className={cn(
                        "pointer-events-none absolute top-1 z-10 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100 group-has-[[aria-expanded=true]]/message:opacity-100 [@media(hover:none)]:transition-none",
                        // Hover keeps the date in the side margin. Touch leaves that margin for the bubble and drops the revealed time under it.
                        message.role === "user"
                          ? "start-0 max-w-[max(8rem,16%)] text-start"
                          : "end-0 max-w-[max(8rem,12%)] text-end",
                        "[@media(hover:none)]:group-hover/message:static [@media(hover:none)]:group-focus-within/message:static [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:static",
                        "[@media(hover:none)]:group-hover/message:block [@media(hover:none)]:group-focus-within/message:block [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:block",
                        "[@media(hover:none)]:group-hover/message:mt-1 [@media(hover:none)]:group-focus-within/message:mt-1 [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:mt-1",
                        "[@media(hover:none)]:group-hover/message:w-full [@media(hover:none)]:group-focus-within/message:w-full [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:w-full",
                        "[@media(hover:none)]:group-hover/message:max-w-none [@media(hover:none)]:group-focus-within/message:max-w-none [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:max-w-none",
                        message.role === "user"
                          ? "[@media(hover:none)]:group-hover/message:text-end [@media(hover:none)]:group-focus-within/message:text-end [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:text-end"
                          : "[@media(hover:none)]:group-hover/message:text-start [@media(hover:none)]:group-focus-within/message:text-start [@media(hover:none)]:group-has-[[aria-expanded=true]]/message:text-start",
                      )}
                    >
                      {formatMessageTime(message.createdAt, i18n.locale || "en")}
                    </time>
                  ) : null}
                  {!peerReceipt && messageReactions ? (
                    <div
                      data-testid="message-reactions"
                      className={cn(
                        "mt-1 flex flex-wrap gap-1",
                        alignedBot && "ms-10",
                        message.role === "user" && "justify-end",
                      )}
                    >
                      {[...messageReactions].map(([emoji, count]) => (
                        <span
                          key={emoji}
                          className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs"
                        >
                          {emoji}
                          {count > 1 ? ` ${count}` : ""}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </Fragment>
            );
          })}
          {workingStatus ? (
            <div className={singleChat && items.length ? "mt-[22px]" : undefined}>
              <ActiveBotGlyph
                bots={[workingStatus.bot]}
                label={workingStatus.label}
                narrationStatus={workingStatus.label}
                testId="run-status"
              />
            </div>
          ) : null}
          {quotaWaits.map(({ id, bot, label }) => (
            <div
              key={id}
              className={singleChat && (items.length || workingStatus) ? "mt-[22px]" : undefined}
            >
              <ActiveBotGlyph bots={[bot]} label={label} narrationStatus={label} wrapNarration />
            </div>
          ))}
        </div>
      </div>
      {!paused && !readOnly && quoteDraft ? (
        <QuoteSelectionButton
          range={quoteDraft.range}
          onQuote={() => {
            onQuote(quoteDraft.message, quoteDraft.text);
            window.getSelection()?.removeAllRanges();
            setQuoteDraft(null);
          }}
        />
      ) : null}
      <button
        ref={jumpButtonRef}
        type="button"
        aria-label={t`Jump to latest`}
        aria-hidden={atEnd}
        tabIndex={atEnd ? -1 : 0}
        onClick={jumpToLatest}
        className={`absolute bottom-4 left-1/2 z-20 flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-[13px] text-foreground shadow-pop transition-[opacity,transform,background-color] duration-200 ease-[cubic-bezier(.22,1,.36,1)] hover:bg-accent motion-reduce:transition-none ${
          atEnd ? "pointer-events-none translate-y-2 opacity-0" : "translate-y-0 opacity-100"
        }`}
      >
        <ArrowDown size={14} strokeWidth={1.8} />
        <Trans>Jump to latest</Trans>
      </button>
    </div>
  );
});

/**
 * Floating Quote action anchored to the selection's bounding rect. Measures
 * itself after mount so it can flip below the selection when there is no room
 * above and stay clamped inside the viewport; re-anchors on scroll/resize.
 */
const QuoteSelectionButton = memo(function QuoteSelectionButton({
  range,
  onQuote,
}: {
  range: Range;
  onQuote: () => void;
}) {
  const { t } = useLingui();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [placement, setPlacement] = useState<{
    top: number;
    left: number;
  } | null>(null);

  useLayoutEffect(() => {
    const update = () => {
      if (range.collapsed || !document.contains(range.commonAncestorContainer)) {
        setPlacement(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      const width = buttonRef.current?.offsetWidth ?? 0;
      const height = buttonRef.current?.offsetHeight ?? 0;
      const top = rect.top >= height + 8 ? rect.top - height - 8 : rect.bottom + 8;
      setPlacement({
        top: Math.max(8, Math.min(top, window.innerHeight - height - 8)),
        left: Math.min(
          Math.max(rect.left + rect.width / 2, width / 2 + 8),
          window.innerWidth - width / 2 - 8,
        ),
      });
    };
    update();
    window.addEventListener("resize", update);
    // Scroll doesn't bubble — listen on the capture phase to catch any scroller.
    window.addEventListener("scroll", update, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [range]);

  return createPortal(
    <button
      ref={buttonRef}
      type="button"
      data-quote-selection
      data-testid="quote-selection"
      onMouseDown={(event) => {
        // Keep the highlight alive until the click commits the quote.
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={onQuote}
      style={placement ? { top: placement.top, left: placement.left } : { visibility: "hidden" }}
      className="fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-[13px] font-medium text-foreground shadow-md hover:bg-muted"
    >
      <TextQuote size={13} strokeWidth={2} />
      {t`Quote`}
    </button>,
    document.body,
  );
});
