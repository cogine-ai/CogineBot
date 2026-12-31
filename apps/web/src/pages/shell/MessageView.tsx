import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChatLinkOpenerProvider, ChatMarkdown, LinkifiedText } from "@rakazo/chat-ui/web";
import type {
  Bot,
  MessageBlock,
  MessageReaction,
  ThreadMessage,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import {
  canReactToThreadMessage,
  isOwnThreadMessage,
  MESSAGE_REACTIONS,
  supportsImageEdits,
} from "@rakazo/contracts";
import type { ComposerMention, PeerReceiptTarget } from "@rakazo/core";
import {
  askUserBatchQuestions,
  isCollapsibleLongBotMessage,
  isPeerReceiptBlocks,
  isToolActivityBlock,
  messageBlocksForQuestionCards,
  modelConnectionPrompt,
  peerReceiptId,
  peerReceiptStatus,
  pendingRoutineOffer,
  plainTextFromMarkdown,
  replyAttachment,
  replyableSubagent,
  replyPageBlocks,
  TAKEOVER_COMPUTER_PENDING_STATE,
  TAKEOVER_REMINDER_TEXT,
  withoutLegacyPageCardFallbacks,
  withPageReplyContext,
} from "@rakazo/core";
import {
  BotAvatar,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  MoreHorizontal,
  Reply,
  Share,
  Smile,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { memo, useEffect, useRef, useState } from "react";
import { ArtifactFileCard } from "../../components/ArtifactFileCard";
import { AskBatchCard, AskCard } from "../../components/AskCard";
import { CollaborationMarker } from "../../components/ai/CollaborationMarker";
import { ConversationCard } from "../../components/ai/ConversationCard";
import { CloudAgentCard } from "../../components/CloudAgentCard";
import { MessageHoverMetadata } from "../../components/MessageHoverMetadata";
import { PageBlockCard } from "../../components/pages/PageBlockCard";
import { ReplyPageDialog } from "../../components/pages/ReplyPageDialog";
import {
  LIVE_TOOL_STEP_WINDOW,
  StandaloneToolActivity,
  ToolActivityDisclosure,
  ToolOnlyNarration,
  ToolSteps,
} from "../../components/ToolActivityDisclosure";
import { SkillDraftCard } from "../../components/teach/SkillDraftCard";
import { UsageCheckCard } from "../../components/UsageCheckCard";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { writeClipboard } from "../../lib/copy-text";
import { copyableMessageText } from "../../lib/message-text";
import { messageProviderLabel } from "../../lib/messaging";
import type { PageBlock } from "../../lib/page-cards";
import { useOpenPage } from "../../lib/pages";
import {
  isToolOnlyNarration,
  renderableMessageBlocks,
  shouldRenderToolCard,
  toolStepCount,
} from "../../lib/tool-activity-view";
import { ReplyLine } from "./chat-context";
import { FirstRunAction, FirstRunModelAction } from "./FirstRunAction";
import { SentMentionText, useBotIdentityTextColor } from "./mention-display";
import {
  AppConnectCard,
  ArtifactImage,
  ChartBlockView,
  ChoiceCard,
  HistorySourcesCard,
  McpApprovalCard,
} from "./message-cards";
import type { AddRoutine } from "./RoutineOfferCard";
import { RoutineOfferCard } from "./RoutineOfferCard";
import type { SubagentDetails } from "./SubagentCard";
import { SubagentCard } from "./SubagentCard";
import { singleBotCardClass } from "./single-bot-message-layout";

/** Identity colour for bots the roster no longer knows about. */
export const FALLBACK_BOT_COLOR = "#85858A";

export function previewMessageText(message: ThreadMessage): string {
  const helper = replyableSubagent(message);
  if (helper) return helper.task || helper.name;
  const blocks = withoutLegacyPageCardFallbacks(message.blocks);
  const text = blocks
    .map((block) => {
      if (block.kind === "channel_message") return block.text;
      if (block.kind === "text") {
        // Bot text is Markdown; user text is already plain.
        return message.role === "bot" ? plainTextFromMarkdown(block.text) : block.text;
      }
      return "";
    })
    .filter(Boolean)
    .join(" ")
    .trim();
  if (text) return text;
  const page = blocks.find((block) => block.kind === "page");
  if (page) return page.title;
  const attachment = replyAttachment(blocks);
  if (attachment) return attachment.kind === "image" ? t`Photo` : attachment.name || t`Attachment`;
  return t`Message`;
}

export function MessageHoverActions({
  target,
  memberGrant,
  message,
  side,
  onReply,
  onReact,
  compact,
}: {
  compact?: boolean;
  target: ArtifactTarget;
  memberGrant?: string;
  message: ThreadMessage;
  side: "start" | "end";
  onReply: (message: ThreadMessage) => void;
  onReact: (message: ThreadMessage, reaction: MessageReaction) => Promise<void>;
}) {
  const { t } = useLingui();
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [shareReply, setShareReply] = useState(false);
  const pageBlocks = moreOpen || shareReply ? replyPageBlocks(message) : [];
  const [reactionsOpen, setReactionsOpen] = useState(false);

  // Streaming progress bubbles keep hover free for selection / stop clicks.
  if (message.id.startsWith("progress:") || message.id.startsWith("subagent:")) return null;

  function copyMessage(event: MouseEvent<HTMLElement>) {
    const item = event.currentTarget;
    const text = copyableMessageText(message);
    setCopyFailed(!text);
    if (!text) return;
    void writeClipboard(text).then((ok) => {
      setCopyFailed(!ok);
      // The fallback can restore focus to the closing item before it unmounts.
      const trigger = moreTriggerRef.current;
      if (document.activeElement === item && trigger?.getAttribute("aria-expanded") === "false") {
        trigger.focus({ preventScroll: true });
      }
    });
  }

  const iconButtonClass =
    "grid h-7 w-7 place-items-center text-muted-foreground transition-colors hover:text-foreground";

  return (
    <MessageHoverMetadata
      pinned={moreOpen || reactionsOpen || copyFailed}
      side={side}
      compact={compact}
    >
      <div data-testid="message-hover-actions" className="flex items-center gap-0.5">
        {canReactToThreadMessage(message) ? (
          <Popover open={reactionsOpen} onOpenChange={setReactionsOpen}>
            <PopoverTrigger
              aria-label={t`React`}
              className={cn(
                iconButtonClass,
                "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
              )}
            >
              <Smile size={15} strokeWidth={1.7} />
            </PopoverTrigger>
            <PopoverContent
              align={side === "end" ? "start" : "end"}
              className="w-auto flex-row gap-0 rounded-2xl p-1.5"
              aria-label={t`Reactions`}
            >
              {MESSAGE_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  aria-label={emoji}
                  className="grid h-11 w-11 place-items-center rounded-xl text-2xl hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => {
                    setReactionsOpen(false);
                    void onReact(message, emoji);
                  }}
                >
                  {emoji}
                </button>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
        <button
          type="button"
          aria-label={t`Reply`}
          onClick={() => onReply(message)}
          className={cn(
            iconButtonClass,
            "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
          )}
        >
          <Reply size={15} strokeWidth={1.7} />
        </button>
        <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownMenuTrigger
            ref={moreTriggerRef}
            aria-label={t`More`}
            className={cn(
              iconButtonClass,
              "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
            )}
          >
            <MoreHorizontal size={15} strokeWidth={1.7} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align={side === "end" ? "start" : "end"}>
            <DropdownMenuItem
              onClick={() => {
                setMoreOpen(false);
                onReply(message);
              }}
            >
              <Reply size={14} strokeWidth={1.7} />
              <Trans>Reply</Trans>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={copyMessage}>
              <Copy size={14} strokeWidth={1.7} />
              <Trans>Copy</Trans>
            </DropdownMenuItem>
            {pageBlocks.length > 0 && (
              <DropdownMenuItem
                onClick={() => {
                  setMoreOpen(false);
                  setShareReply(true);
                }}
              >
                <Share size={14} strokeWidth={1.7} />
                <Trans>Share as page</Trans>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {shareReply && pageBlocks.length > 0 && (
          <ReplyPageDialog
            target={{ ...target, memberGrant }}
            messageId={message.id}
            includeCharts={pageBlocks.some((block) => block.kind === "chart")}
            onClose={() => setShareReply(false)}
          />
        )}
        <span
          role="status"
          className={copyFailed ? "whitespace-nowrap text-xs text-destructive" : "sr-only"}
        >
          {copyFailed ? <Trans>Copy failed</Trans> : null}
        </span>
      </div>
    </MessageHoverMetadata>
  );
}

export function MessagingDeliveryLabel({
  delivery,
  singleChat,
}: {
  delivery: NonNullable<ThreadMessage["messagingDelivery"]>;
  singleChat?: boolean;
}) {
  const { t } = useLingui();
  const labels = {
    sending: t`Sending to channel`,
    accepted: t`Accepted by channel`,
    delivered: t`Delivered to channel`,
    partial_failure: t`Partially sent to channel`,
    failed: t`Could not send to channel`,
    unknown: t`Channel delivery unconfirmed`,
  };
  const detail =
    delivery.reason === "reply_window_closed"
      ? t`Ask the recipient to send a new WhatsApp message before replying.`
      : delivery.reason === "attachment_unavailable"
        ? t`An attachment could not be sent.`
        : undefined;
  return (
    <div
      data-testid="message-channel-delivery"
      className={cn("ms-8 text-xs text-muted-foreground", singleChat ? "mt-2.5" : "mt-1")}
    >
      {detail ? (
        <details>
          <summary className="cursor-pointer">{labels[delivery.state]}</summary>
          <div>{detail}</div>
        </details>
      ) : (
        labels[delivery.state]
      )}
    </div>
  );
}

function renderMessageBlocks(
  blocks: readonly MessageBlock[],
  readOnly: boolean,
  render: (block: MessageBlock, index: number) => ReactNode,
) {
  return blocks.map((block, index) => {
    const content = render(block, index);
    const changesState =
      block.kind === "choice" ||
      block.kind === "app_connect" ||
      block.kind === "mcp_approval" ||
      block.kind === "skill_draft" ||
      block.kind === "computer";
    return readOnly && content && changesState ? (
      <fieldset key={index} className="contents" disabled>
        {content}
      </fieldset>
    ) : (
      content
    );
  });
}

export function isStandaloneHandoff(blocks: readonly MessageBlock[]) {
  return blocks.length === 1 && blocks[0]?.kind === "handoff";
}

function HandoffSummary({ label, status, text }: { label: string; status?: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex min-w-0 max-w-full flex-col items-center">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-8 max-w-full items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="min-w-0 py-1 text-balance wrap-anywhere" dir="auto">
          {label}
        </span>
        {status && <span className="shrink-0">· {status}</span>}
        <ChevronRight
          size={14}
          aria-hidden
          className={cn("shrink-0", expanded ? "rotate-90" : "rtl:rotate-180")}
        />
      </button>
      {expanded && (
        <div
          dir="auto"
          className="mt-1 min-w-0 max-w-full rounded-2xl bg-muted px-4 py-3 text-sm leading-relaxed"
        >
          <ChatMarkdown>{text}</ChatMarkdown>
        </div>
      )}
    </div>
  );
}

function CollapsibleBotText({
  text,
  isLatest,
  isStreaming,
  revealExpanded,
  children,
}: {
  text: string;
  isLatest?: boolean;
  isStreaming?: boolean;
  revealExpanded?: boolean;
  children: ReactNode;
}) {
  const collapsible = isCollapsibleLongBotMessage(text, { isLatest, isStreaming });
  const [expanded, setExpanded] = useState(Boolean(revealExpanded));
  useEffect(() => {
    if (revealExpanded) setExpanded(true);
  }, [revealExpanded]);
  if (!collapsible) return children;
  const collapsed = !expanded;
  return (
    <div className="min-w-0 max-w-full">
      <div className="relative">
        <div
          data-testid="collapsible-bot-text"
          data-collapsed={collapsed ? "true" : "false"}
          className={collapsed ? "max-h-[320px] overflow-hidden" : undefined}
        >
          {children}
        </div>
        {collapsed ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-background via-background/85 to-transparent"
          />
        ) : null}
      </div>
      <button
        type="button"
        data-testid="toggle-long-bot-message"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className={cn(
          "mt-1.5 inline-flex items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-[12.5px] font-medium transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
          collapsed ? "text-foreground/85" : "text-muted-foreground",
        )}
      >
        {collapsed ? (
          <>
            <ChevronDown aria-hidden="true" className="size-3.5" />
            <Trans>Show full message</Trans>
          </>
        ) : (
          <>
            <ChevronUp aria-hidden="true" className="size-3.5" />
            <Trans>Show less</Trans>
          </>
        )}
      </button>
    </div>
  );
}

export const MessageView = memo(function MessageView({
  artifactDescriptions,
  artifactTarget,
  canAnswer,
  message,
  onOpenLink,
  readOnly,
  singleBot,
  hasBotThreadAccent,
  userContinues,
  onAnswer,
  onReply,
  onOpenBot,
  onOpenPeerMessages,
  subagentDetails,
  selectedPeerReceiptId,
  peerReplyTimes,
  receiptPlacement,
  holdingLabel,
  groupReplyTimes,
  inGroup,
  speakerName,
  speakerAt,
  memberName,
  peerBot,
  mentionTargets,
  replyParent,
  onJumpToMessage,
  onOpenReplyChain,
  onRefresh,
  onImageEditSent,
  onBotChanged,
  onConnectionsChanged,
  modelConnected,
  onConnectModel,
  onReviewMcp,
  onManageWebsiteAccess,
  onAddRoutine,
  voiceReady,
  speaking,
  onSpeak,
  onOpenComputer,
  showToolActivity,
  isLatestBotMessage,
  revealExpanded,
  hoverActions,
  pageUpdated,
}: {
  artifactDescriptions: ReadonlyMap<string, string>;
  artifactTarget: ArtifactTarget;
  canAnswer: boolean;
  message: ThreadMessage;
  onOpenLink?: (href: string) => boolean;
  readOnly: boolean;
  singleBot?: Pick<Bot, "id" | "color" | "chatAccess">;
  hasBotThreadAccent?: boolean;
  userContinues?: boolean;
  onAnswer: (
    message: ThreadMessage,
    text: string,
    username?: string,
    login?: WebsiteLoginAnswer,
  ) => Promise<void>;
  onOpenBot: (botId: string) => void;
  onReply?: (message: ThreadMessage) => void;
  onOpenPeerMessages: (peer: PeerReceiptTarget, trigger: HTMLButtonElement) => void;
  subagentDetails?: SubagentDetails;
  selectedPeerReceiptId?: string;
  peerReplyTimes?: ReadonlyMap<string, string>;
  receiptPlacement?: "body" | "footer";
  holdingLabel?: ReactNode;
  groupReplyTimes?: ReadonlyMap<string, string>;
  inGroup?: boolean;
  speakerName?: string;
  speakerAt?: string;
  memberName?: (botId: string | undefined) => string | undefined;
  peerBot: (botId: string) => { name?: string; color: string; status?: string } | undefined;
  mentionTargets: readonly ComposerMention[];
  replyParent?: ThreadMessage;
  onJumpToMessage?: (messageId: string) => void;
  onOpenReplyChain?: (messageId: string) => void;
  onRefresh: () => Promise<void>;
  onImageEditSent?: (seq: number) => void;
  onBotChanged: () => Promise<void>;
  onConnectionsChanged: () => void;
  modelConnected?: boolean;
  onConnectModel?: () => void;
  onReviewMcp: (serverId?: string) => void;
  onManageWebsiteAccess?: () => void;
  onAddRoutine: AddRoutine;
  voiceReady: boolean;
  speaking: boolean;
  onSpeak: () => void;
  onOpenComputer: (botId?: string) => void;
  showToolActivity: boolean;
  isLatestBotMessage?: boolean;
  revealExpanded?: boolean;
  hoverActions?: ReactNode;
  pageUpdated?: (block: PageBlock) => boolean;
}) {
  const { t } = useLingui();
  const openPage = useOpenPage();
  const isNarration =
    message.role === "bot" &&
    message.blocks.length > 0 &&
    message.blocks.every(
      (block) => block.kind === "text" || block.kind === "progress" || block.kind === "steps",
    );
  const isLive = message.id.startsWith("progress:");
  const quoteMessageId = message.id.includes(":") ? undefined : message.id;
  const visibleNarrationBlocks = renderableMessageBlocks(message.blocks, showToolActivity);

  const singleChat = Boolean(singleBot);
  const ownMessage = isOwnThreadMessage(message);
  const coloredUserBubble = singleChat && hasBotThreadAccent && ownMessage;
  const handoffOnly = isStandaloneHandoff(message.blocks);
  const alignedBot =
    !handoffOnly &&
    message.role === "bot" &&
    (receiptPlacement === "body" || !isPeerReceiptBlocks(message.blocks));
  const cardClass = singleChat ? singleBotCardClass : undefined;
  const botTextClass =
    "min-w-0 max-w-full text-[15px] leading-[1.65] text-foreground has-[.rk-table-card]:w-full";
  const replyBotId = message.replyPreview?.botId ?? replyParent?.botId;
  const speakerId = message.botId ?? singleBot?.id;
  const speakerBot = speakerId ? peerBot(speakerId) : undefined;
  const currentBot = singleBot && speakerId === singleBot.id;
  const avatarColor = speakerBot?.color ?? (currentBot ? singleBot.color : FALLBACK_BOT_COLOR);
  const speakerColor = useBotIdentityTextColor(speakerBot?.color);
  const noticeBlock =
    message.role === "bot"
      ? message.blocks.find((block) => block.kind === "text" && block.ownerNotice)
      : undefined;
  const noticeKind = noticeBlock?.kind === "text" ? noticeBlock.ownerNotice : undefined;
  const noticeLabel = noticeKind
    ? {
        decide: t`Needs you`,
        ready: t`Ready to check`,
        stuck: t`Stuck`,
        proposal: t`Proposal`,
      }[noticeKind]
    : null;
  const notice = noticeLabel ? (
    <span
      className={cn(
        "shrink-0 text-xs text-muted-foreground",
        speakerName && "ms-auto",
        noticeKind === "ready" && "text-success",
        (noticeKind === "decide" || noticeKind === "stuck") && "text-warning",
      )}
    >
      {noticeLabel}
    </span>
  ) : null;
  const header = speakerName ? (
    <div
      data-testid="message-speaker"
      className="mb-1.5 flex min-w-0 items-center gap-3 text-[13px] font-medium text-foreground"
      dir="auto"
    >
      <BotAvatar color={avatarColor} identity={speakerId} size={28} />
      <span
        className={cn(
          "min-w-0 truncate",
          currentBot &&
            (hasBotThreadAccent ? "text-bot dark:text-bot-thread-name-dark" : "text-bot-ink"),
        )}
        style={currentBot ? undefined : { color: speakerColor }}
      >
        {speakerName}
      </span>
      {!isLive ? (
        <time
          dateTime={speakerAt ?? message.createdAt}
          className="shrink-0 text-xs font-normal text-muted-foreground"
        >
          {new Date(speakerAt ?? message.createdAt).toLocaleTimeString(i18n.locale || "en", {
            hour: "2-digit",
            minute: "2-digit",
            ...(speakerAt ? { hourCycle: "h23" } : {}),
          })}
        </time>
      ) : null}
      {holdingLabel}
      {notice}
    </div>
  ) : null;
  const reply = (
    <ReplyLine
      target={artifactTarget}
      message={message}
      fallbackText={replyParent ? previewMessageText(replyParent) : undefined}
      author={
        (message.replyPreview?.role ?? replyParent?.role) === "user"
          ? (message.replyPreview?.teammate ?? replyParent?.teammate ?? t`You`)
          : ((replyBotId ? peerBot(replyBotId)?.name : undefined) ??
            memberName?.(replyBotId) ??
            t`Bot`)
      }
      onJump={readOnly ? undefined : onJumpToMessage}
      onOpenReplyChain={readOnly ? undefined : onOpenReplyChain}
      className={alignedBot ? "" : undefined}
    />
  );
  const offer =
    !readOnly && currentBot && singleBot?.chatAccess?.kind !== "member" && alignedBot
      ? pendingRoutineOffer(message.blocks)
      : undefined;
  function withContext(content: ReactNode) {
    return (
      <ChatLinkOpenerProvider value={message.role === "bot" ? onOpenLink : undefined}>
        {header}
        {alignedBot ? (
          <div data-testid="bot-message-column" className="ms-10 flex min-w-0 flex-col gap-2.5">
            {!header && notice}
            {reply}
            {content}
            {offer && speakerId && (
              <RoutineOfferCard
                key={message.id}
                botId={speakerId}
                messageId={message.id}
                offer={offer}
                onAddRoutine={onAddRoutine}
                onRefresh={onRefresh}
              />
            )}
          </div>
        ) : (
          <>
            {!header && notice}
            {reply}
            {content}
          </>
        )}
      </ChatLinkOpenerProvider>
    );
  }

  function renderPeerReceipt(
    block: Extract<MessageBlock, { kind: "bot_message_sent" | "bot_message_received" }>,
    index: number,
  ) {
    const sent = block.kind === "bot_message_sent";
    const peer = sent ? block.toBotName : block.fromBotName;
    const peerBotId = sent ? block.toBotId : block.fromBotId;
    const receiptId = peerReceiptId(message, index);
    const repliedAt = sent
      ? inGroup
        ? groupReplyTimes?.get(peerBotId)
        : peerReplyTimes?.get(receiptId)
      : undefined;
    let status: string | undefined;
    const delivery = peerReceiptStatus(block);
    if (delivery === "policy_disabled") {
      status = t`Automatic collaboration stopped`;
    } else if (delivery === "outcome_unknown") {
      status = t`Result unknown`;
    } else if (sent) {
      if (repliedAt) {
        const time = new Intl.DateTimeFormat(i18n.locale || "en", {
          hour: inGroup ? "numeric" : "2-digit",
          minute: "2-digit",
          ...(inGroup ? {} : { hourCycle: "h23" }),
        }).format(new Date(repliedAt));
        status =
          inGroup && delivery === "waiting_peer"
            ? t`Replied ${time} · waiting for the next reply`
            : t`Replied ${time}`;
      } else if (delivery === "waiting_peer") {
        status = t`Waiting for reply`;
      } else if (delivery === "completed") {
        status = t`Done`;
      }
    }
    return (
      <CollaborationMarker
        key={index}
        ariaLabel={sent ? t`Messaged ${peer}` : t`Message from ${peer}`}
        status={status}
        confidential={block.confidential}
        confidentialLabel={t({ message: "Private", context: "peer confidential" })}
        selected={selectedPeerReceiptId === receiptId}
        color={peerBot(peerBotId)?.color ?? FALLBACK_BOT_COLOR}
        identity={peerBotId}
        label={sent ? t`Messaged` : t`Message from`}
        peerName={peer}
        onClick={(event) =>
          onOpenPeerMessages(
            { receiptId, botId: message.botId, peerBotId, peerBotName: peer },
            event.currentTarget,
          )
        }
      />
    );
  }

  if (receiptPlacement === "footer") {
    return (
      <>
        {header}
        {message.blocks.map((block, index) =>
          block.kind === "bot_message_sent" ? renderPeerReceipt(block, index) : null,
        )}
      </>
    );
  }

  const [report] = message.blocks;
  if (isNarration && message.blocks.length === 1 && report?.kind === "text" && report.usageCheck) {
    return withContext(
      <div className="relative w-fit max-w-full">
        <UsageCheckCard check={report.usageCheck} />
        {hoverActions}
      </div>,
    );
  }
  if (isNarration) {
    if (visibleNarrationBlocks.length === 0) return null;
    if (isToolOnlyNarration(message.blocks, showToolActivity)) {
      return withContext(
        <div className={cn("relative w-fit max-w-full", alignedBot && "flex flex-col gap-2.5")}>
          <ToolOnlyNarration blocks={visibleNarrationBlocks} live={isLive} aligned={alignedBot} />
          {hoverActions}
        </div>,
      );
    }
    const combinedNarrationText = visibleNarrationBlocks
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("\n");
    const narrationStreaming =
      isLive || visibleNarrationBlocks.some((block) => block.kind === "progress");
    return withContext(
      <div className="relative w-fit max-w-full has-[.rk-table-card]:w-full [@media(hover:none)]:w-full">
        <div
          data-testid="message-bot-bubble"
          className={cn(botTextClass, "space-y-2.5")}
          dir="auto"
        >
          <CollapsibleBotText
            text={combinedNarrationText}
            isLatest={isLatestBotMessage}
            isStreaming={narrationStreaming}
            revealExpanded={revealExpanded}
          >
            <div className="space-y-2.5">
              {visibleNarrationBlocks.map((block, i) => {
                if (block.kind === "steps") {
                  return (
                    <ToolActivityDisclosure
                      key={i}
                      live={isLive}
                      stepCount={toolStepCount(block.steps)}
                      durationMs={block.durationMs}
                    >
                      <ToolSteps
                        steps={block.steps}
                        currentIndex={isLive ? block.steps.length - 1 : undefined}
                        limit={isLive ? LIVE_TOOL_STEP_WINDOW : undefined}
                      />
                    </ToolActivityDisclosure>
                  );
                }
                if (block.kind === "text") {
                  return (
                    <div key={i} data-quote-message-id={quoteMessageId}>
                      <ChatMarkdown onOpenPage={openPage}>{block.text}</ChatMarkdown>
                    </div>
                  );
                }
                if (block.kind === "progress") {
                  return (
                    <div key={i}>
                      <ChatMarkdown onOpenPage={openPage} streaming>
                        {block.text}
                      </ChatMarkdown>
                    </div>
                  );
                }
                return null;
              })}
            </div>
          </CollapsibleBotText>
          {!isLive && voiceReady && message.blocks.some((block) => block.kind === "text") ? (
            <button
              type="button"
              aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
              onClick={onSpeak}
              className="text-[12px] text-muted-foreground hover:text-foreground"
            >
              {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
            </button>
          ) : null}
        </div>
        {hoverActions}
      </div>,
    );
  }
  function renderBlocks() {
    const blocks = messageBlocksForQuestionCards(
      message.blocks,
      Boolean("botId" in artifactTarget ? artifactTarget.botId : message.botId),
    );
    const questions = askUserBatchQuestions(blocks);
    if (questions) {
      return (
        <AskBatchCard
          questions={questions}
          canAnswer={canAnswer && !readOnly}
          onAnswer={(answer) => onAnswer(message, answer)}
        />
      );
    }
    const firstRun = blocks.find((candidate) => candidate.kind === "first_run_action");
    const hasConnectModel = blocks.some(
      (candidate) => candidate.kind === "first_run_action" && candidate.action === "connect_model",
    );
    const firstTextBlock = blocks.find((candidate) => candidate.kind === "text");
    const isCollapsibleOrdinaryBotText = (block: MessageBlock): boolean => {
      if (message.role !== "bot" || block.kind !== "text") return false;
      if (block.text === modelConnectionPrompt && hasConnectModel) return false;
      if (
        firstRun?.action === "connect_t3" &&
        block.text ===
          "I need T3 Code to work on your code. Connect it here and I’ll pick this up." &&
        "botId" in artifactTarget &&
        artifactTarget.botId
      )
        return false;
      if (firstRun?.action === "chief_welcome" && firstTextBlock === block) return false;
      return true;
    };
    return (
      <div
        className={cn(
          "relative w-fit max-w-full has-[.rk-table-card]:w-full has-[[data-testid=message-chart-card]]:w-full has-[[data-testid=page-card]]:w-full [@media(hover:none)]:w-full",
          "flex flex-col gap-2.5",
          singleChat && ownMessage && "items-end",
          alignedBot && "items-start",
          handoffOnly && "mx-auto items-center",
        )}
      >
        {message.teammate && (
          <span className="text-xs font-medium text-muted-foreground">{message.teammate}</span>
        )}
        {renderMessageBlocks(blocks, readOnly, (block, i) => {
          if (block.kind === "history_sources") return <HistorySourcesCard key={i} block={block} />;
          if (block.kind === "page")
            return <PageBlockCard key={i} block={block} updated={pageUpdated?.(block)} />;
          if (block.kind === "steps" && shouldRenderToolCard(block, showToolActivity)) {
            return (
              <StandaloneToolActivity
                key={i}
                live={isLive}
                steps={block.steps}
                stepCount={toolStepCount(block.steps)}
                durationMs={block.durationMs}
                aligned={alignedBot}
              />
            );
          }
          if (isToolActivityBlock(block)) return null;
          const deliveryStatus =
            "deliveryStatus" in block
              ? block.deliveryStatus === "policy_disabled"
                ? t`Automatic collaboration stopped`
                : block.deliveryStatus === "waiting_peer"
                  ? t`Waiting…`
                  : block.deliveryStatus === "completed"
                    ? t`Done`
                    : undefined
              : undefined;
          if (block.kind === "handoff") {
            const from = memberName?.(block.fromBotId) ?? t`bot`;
            const to = memberName?.(block.toBotId) ?? t`bot`;
            return (
              <HandoffSummary
                key={i}
                label={t`${from} messaged ${to}`}
                status={deliveryStatus}
                text={block.text}
              />
            );
          }
          if (block.kind === "bot_message_sent" || block.kind === "bot_message_received") {
            return block.kind === "bot_message_sent" && receiptPlacement === "body"
              ? null
              : renderPeerReceipt(block, i);
          }
          if (block.kind === "channel_message") {
            return (
              <div
                key={i}
                className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
              >
                <span>
                  {messageProviderLabel(block.provider, block.transport)} · {block.fromLabel}:{" "}
                  {block.text}
                </span>
              </div>
            );
          }
          if (block.kind === "meta") {
            return (
              <div
                key={i}
                className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
              >
                <span className="text-warning">◷</span>
                <span>
                  {message.role === "system" && block.text === TAKEOVER_REMINDER_TEXT
                    ? t({
                        id: "Your screen handoff is still open. Use the takeover card above when you are ready, or stop the task.",
                        message:
                          "Your screen handoff is still open. Use the takeover card above when you are ready, or stop the task.",
                      })
                    : block.text}
                </span>
              </div>
            );
          }
          if (block.kind === "progress") {
            return (
              <div
                key={i}
                className="flex w-fit max-w-full justify-start has-[.rk-table-card]:w-full [@media(hover:none)]:w-full"
              >
                <div data-testid="message-bot-bubble" className={botTextClass} dir="auto">
                  <ChatMarkdown onOpenPage={openPage} streaming>
                    {block.text}
                  </ChatMarkdown>
                </div>
              </div>
            );
          }
          if (block.kind === "subagent") {
            return (
              <SubagentCard
                key={i}
                message={message}
                block={block}
                className={cn(!singleChat && "max-w-[90%]", cardClass)}
                details={subagentDetails}
                readOnly={readOnly}
                onReply={!readOnly && replyableSubagent(message) === block ? onReply : undefined}
              />
            );
          }
          if (block.kind === "child_bot") {
            const removed = block.status === "deleted" || block.status === "archived";
            return (
              <button
                key={i}
                type="button"
                disabled={removed}
                onClick={() => onOpenBot(block.botId)}
                className={cn(
                  "w-[min(340px,100%)] rounded-[18px] border border-border bg-muted px-[18px] py-4 text-start disabled:opacity-60",
                  !singleChat && "w-[min(340px,90%)]",
                  cardClass,
                )}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[15px] font-medium text-foreground" dir="auto">
                    {block.name}
                  </span>
                  <span
                    className={`rounded-full px-[11px] py-1 text-[13px] ${
                      removed ? "bg-destructive/15 text-destructive" : "bg-success/15 text-success"
                    }`}
                  >
                    {block.status === "archived" ? (
                      <Trans>archived</Trans>
                    ) : block.status === "deleted" ? (
                      <Trans>deleted</Trans>
                    ) : (
                      <Trans>bot</Trans>
                    )}
                  </span>
                </div>
                <div className="mt-2 text-[14.5px] leading-[1.5] text-foreground/75" dir="auto">
                  {removed
                    ? block.status === "archived"
                      ? t`Archived. Chat, memory, and files kept.`
                      : t`Removed with chat, computer, and memory.`
                    : block.title || t`Opened its thread.`}
                </div>
                {deliveryStatus ? (
                  <div className="mt-2 text-[13px] text-muted-foreground">{deliveryStatus}</div>
                ) : null}
              </button>
            );
          }
          if (block.kind === "choice") {
            const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
            if (!botId) return null;
            return <ChoiceCard key={i} botId={botId} block={block} onBotChanged={onBotChanged} />;
          }
          if (block.kind === "first_run_action") {
            if (message.role !== "bot") return null;
            if (block.action === "connect_model")
              return (
                <FirstRunModelAction
                  key={i}
                  connected={modelConnected}
                  onConnect={readOnly ? undefined : onConnectModel}
                />
              );
            if (!("botId" in artifactTarget) || !artifactTarget.botId) return null;
            return (
              <FirstRunAction
                key={i}
                action={block.action}
                botId={artifactTarget.botId}
                messageId={message.id}
                readOnly={readOnly}
                className={cardClass}
              />
            );
          }
          if (block.kind === "app_connect") {
            const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
            if (!botId) return null;
            return (
              <div key={i} className="flex w-full max-w-full justify-start">
                <AppConnectCard
                  botId={botId}
                  messageId={message.id}
                  block={block}
                  onConnectionsChanged={onConnectionsChanged}
                />
              </div>
            );
          }
          if (block.kind === "chart")
            return <ChartBlockView key={i} name={block.name} spec={block.spec} data={block.data} />;
          if (block.kind === "mcp_approval") {
            const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
            if (!botId) return null;
            return (
              <div key={i} className="flex w-full max-w-full justify-start">
                <McpApprovalCard
                  botId={botId}
                  threadId={message.threadId}
                  block={block}
                  onReviewMcp={onReviewMcp}
                />
              </div>
            );
          }
          if (block.kind === "image") {
            return (
              <div
                key={i}
                className={`flex w-fit max-w-full flex-col ${ownMessage ? "items-end self-end" : "items-start"}`}
              >
                {artifactDescriptions.has(block.artifactId) ? (
                  <span className="max-w-full wrap-anywhere text-xs text-muted-foreground">
                    {block.name} · {artifactDescriptions.get(block.artifactId)}
                  </span>
                ) : null}
                <ArtifactImage
                  target={artifactTarget}
                  artifactId={block.artifactId}
                  name={block.name}
                  edits={block.imageEdits}
                  messageId={
                    !readOnly &&
                    singleBot?.chatAccess?.kind !== "member" &&
                    supportsImageEdits(block.mimeType)
                      ? quoteMessageId
                      : undefined
                  }
                  onImageEditSent={onImageEditSent}
                />
              </div>
            );
          }
          if (block.kind === "file") {
            return (
              <div
                key={i}
                className={`flex w-full max-w-full ${ownMessage ? "justify-end" : "justify-start"}`}
              >
                <ArtifactFileCard
                  target={artifactTarget}
                  artifactId={block.artifactId}
                  filesHref={`/app/artifacts/${encodeURIComponent(block.artifactId)}`}
                  name={block.name}
                  mimeType={block.mimeType}
                  size={block.size}
                  description={artifactDescriptions.get(block.artifactId)}
                />
              </div>
            );
          }
          if (block.kind === "text" && message.role === "user") {
            // Only the persisted Page context can turn a user message's prefix into a Page link.
            const prefix = block.pageContext && withPageReplyContext("", block.pageContext);
            const reference = prefix?.trimEnd();
            const ownerText =
              prefix && (block.text === reference || block.text.startsWith(prefix))
                ? block.text.slice(prefix.length)
                : undefined;
            return (
              <div
                key={i}
                className={cn(
                  "flex w-fit max-w-full [@media(hover:none)]:w-full",
                  ownMessage ? "justify-end" : "justify-start",
                )}
              >
                <div
                  data-testid="message-user-bubble"
                  data-quote-message-id={quoteMessageId}
                  className={cn(
                    "max-w-full whitespace-pre-wrap wrap-anywhere rounded-[18px] px-4 py-2.5 text-[15px] leading-[1.65]",
                    message.teammate
                      ? "bg-muted text-foreground"
                      : coloredUserBubble
                        ? "bg-bot text-white [&_a]:text-inherit"
                        : "bg-chat-user text-chat-user-foreground",
                    userContinues && "rounded-ee-md",
                  )}
                  dir="auto"
                >
                  {reference && ownerText !== undefined ? (
                    <>
                      <LinkifiedText onOpenPage={openPage}>{reference}</LinkifiedText>
                      {ownerText && "\n"}
                    </>
                  ) : null}
                  <SentMentionText
                    text={ownerText ?? block.text}
                    targets={mentionTargets}
                    inheritColor={coloredUserBubble}
                  />
                </div>
              </div>
            );
          }
          if (block.kind === "text") {
            const modelPrompt = block.text === modelConnectionPrompt && hasConnectModel;
            if (modelPrompt && modelConnected) return null;
            if (
              firstRun?.action === "connect_t3" &&
              block.text ===
                "I need T3 Code to work on your code. Connect it here and I’ll pick this up." &&
              message.role === "bot" &&
              "botId" in artifactTarget &&
              artifactTarget.botId
            )
              return null;
            const chiefWelcome = firstRun?.action === "chief_welcome" && firstTextBlock === block;
            if (isCollapsibleOrdinaryBotText(block)) {
              const previous = i > 0 ? blocks[i - 1] : undefined;
              if (previous && isCollapsibleOrdinaryBotText(previous)) return null;
              const runBlocks: Extract<MessageBlock, { kind: "text" }>[] = [block];
              for (let j = i + 1; j < blocks.length; j++) {
                const nextBlock = blocks[j];
                if (nextBlock?.kind === "text" && isCollapsibleOrdinaryBotText(nextBlock)) {
                  runBlocks.push(nextBlock);
                } else {
                  break;
                }
              }
              const combinedText = runBlocks.map((entry) => entry.text).join("\n");
              return (
                <div
                  key={i}
                  className="flex w-fit max-w-full justify-start has-[.rk-table-card]:w-full [@media(hover:none)]:w-full"
                >
                  <div data-testid="message-bot-bubble" className={botTextClass} dir="auto">
                    <CollapsibleBotText
                      text={combinedText}
                      isLatest={isLatestBotMessage}
                      isStreaming={isLive}
                      revealExpanded={revealExpanded}
                    >
                      <div className="space-y-2.5">
                        {runBlocks.map((entry, entryIndex) => (
                          <div key={entryIndex} data-quote-message-id={quoteMessageId}>
                            <ChatMarkdown onOpenPage={openPage}>{entry.text}</ChatMarkdown>
                          </div>
                        ))}
                      </div>
                    </CollapsibleBotText>
                    {voiceReady ? (
                      <button
                        type="button"
                        aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
                        onClick={onSpeak}
                        className="mt-2 text-[12px] text-muted-foreground hover:text-foreground"
                      >
                        {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            }
            const text = modelPrompt
              ? t`I need a model to help with your requests. Connect one here to get started.`
              : chiefWelcome
                ? t`I’m Chief. I can bring in bots that do real engineering work with you:

- **Product** turns your idea into a spec.
- **Coding** writes the code through T3 Code on this computer.
- **Testing** runs it and tells you what breaks.

Tell me what you’re building and I’ll set them up.`
                : block.text;
            return (
              <div
                key={i}
                className="flex w-fit max-w-full justify-start has-[.rk-table-card]:w-full [@media(hover:none)]:w-full"
              >
                <div
                  data-testid={chiefWelcome ? "chief-welcome-bubble" : "message-bot-bubble"}
                  className={botTextClass}
                  dir="auto"
                >
                  <div data-quote-message-id={quoteMessageId}>
                    <ChatMarkdown onOpenPage={openPage}>{text}</ChatMarkdown>
                  </div>
                  {voiceReady ? (
                    <button
                      type="button"
                      aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
                      onClick={onSpeak}
                      className="mt-2 text-[12px] text-muted-foreground hover:text-foreground"
                    >
                      {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          }
          if (block.kind === "card") {
            return (
              <ConversationCard key={i} data-testid="message-summary-card">
                <ul className="grid gap-2 text-sm">
                  {block.lines.map((line) => (
                    <li key={line.k} className="flex min-w-0 items-start gap-2.5">
                      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                      <span className="wrap-anywhere font-medium" dir="auto">
                        {line.k}
                      </span>
                      <span aria-hidden className="text-muted-foreground">
                        →
                      </span>
                      <span className="min-w-0 wrap-anywhere" dir="auto">
                        {line.v}
                      </span>
                    </li>
                  ))}
                </ul>
              </ConversationCard>
            );
          }
          if (block.kind === "ask") {
            return (
              <AskCard
                key={i}
                block={block}
                canAnswer={canAnswer}
                onAnswer={(text, username, login) => onAnswer(message, text, username, login)}
                onManageWebsiteAccess={onManageWebsiteAccess}
              />
            );
          }
          if (block.kind === "cloud_agent") return <CloudAgentCard key={i} block={block} />;
          if (block.kind === "skill_draft") {
            return (
              <div key={i} className="flex w-full justify-start">
                <SkillDraftCard block={block} onRefresh={onRefresh} onAddRoutine={onAddRoutine} />
              </div>
            );
          }
          if (block.kind === "computer") {
            return (
              <div
                key={i}
                data-testid="computer-card"
                className={cn(
                  "w-[340px] rounded-[18px] border border-border bg-muted px-[18px] py-4",
                  cardClass,
                  singleChat && "max-w-full",
                )}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[15px] font-medium text-foreground">
                    <Trans>Computer</Trans>
                  </span>
                  <span
                    className={
                      block.state === TAKEOVER_COMPUTER_PENDING_STATE
                        ? "rounded-full bg-warning/15 px-[11px] py-1 text-[13px] text-warning"
                        : "rounded-full bg-success/15 px-[11px] py-1 text-[13px] text-success"
                    }
                  >
                    {block.state === TAKEOVER_COMPUTER_PENDING_STATE ? (
                      <Trans context="computer takeover">Needs you</Trans>
                    ) : (
                      block.state
                    )}
                  </span>
                </div>
                <div className="my-2.5 text-[14.5px] leading-[1.5] text-foreground/75">
                  <ChatMarkdown onOpenPage={openPage}>{block.text}</ChatMarkdown>
                </div>
                <Button
                  type="button"
                  size="sm"
                  data-testid="computer-card-open"
                  onClick={() => onOpenComputer(message.botId)}
                >
                  <Trans>Open</Trans>
                </Button>
              </div>
            );
          }
          return null;
        })}
        {hoverActions}
      </div>
    );
  }

  return withContext(renderBlocks());
});
