import type {
  DelegatedApproval,
  MessageBlock,
  MessageReaction,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import { canReactToThreadMessage, isOwnThreadMessage, MESSAGE_REACTIONS } from "@rakazo/contracts";
import type { SubagentSelection, SubagentStopTarget } from "@rakazo/core";
import {
  isPeerReceiptBlocks,
  isToolActivityBlock,
  replyableSubagent,
  replyPageBlocks,
  subagentStopTarget,
} from "@rakazo/core";
import * as Clipboard from "expo-clipboard";
import { router, useFocusEffect } from "expo-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GestureResponderEvent, LayoutChangeEvent, TextProps } from "react-native";
import { Alert, AppState, Linking, Platform, Text, View } from "react-native";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../../lib/api";
import { blockText, copyableMobileMessageText, selectableMobileMessageText } from "../../lib/api";
import type { MobileArtifactTarget } from "../../lib/artifact-open";
import { newClientNonce } from "../../lib/client-nonce";
import { useI18n } from "../../lib/i18n";
import { presentMessageActionSheet } from "../../lib/message-action-sheet";
import { buildMessageContextMenu, messageMenuReaction } from "../../lib/message-context-menu";
import { isCenteredAgentEvent, quotableMessageSegments } from "../../lib/message-presentation";
import { captureMobileScope, isMobileScopeCurrent } from "../../lib/mobile-scope";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native";
import { createReplyPage } from "../../lib/pages";
import { selectableTextFromMarkdown } from "../../lib/selectable-text";
import { ThreadReadOnlyContext } from "../../lib/thread-read-only";
import { BotAvatar } from "../bot-avatar";
import type { DocumentArtifactPreviewTarget } from "../document-artifact-preview";
import type { ImageArtifactPreviewTarget } from "../image-artifact-viewer";
import { presentMessageMenu } from "../message-action-menu";
import { MessageContextMenu } from "../message-context-menu";
import { NewestPageCards, PagePreviewRowBounds } from "../pages/page-card";
import { ReplyLine } from "../reply-line";
import { TimeSeparator } from "../time-separator";
import { ChoiceAskCard, pendingChoiceMode } from "./AskBlock";
import { MessageBubble } from "./MessageBubble";
import { speakerColorFor } from "./message-speaker";

export type MessageActionProps = Pick<
  TextProps,
  "onLongPress" | "accessibilityActions" | "onAccessibilityAction"
>;

export type MessageRowActions = {
  reply: (message: MobileMessage) => void;
  stopSubagent: (target: SubagentStopTarget) => Promise<void>;
  quote: (message: MobileMessage) => void;
  select: (text: string) => void;
  speak: (message: MobileMessage) => void;
  react: (message: MobileMessage, reaction: MessageReaction) => void;
  answer: (
    message: MobileMessage,
    answer: string,
    username?: string,
    login?: WebsiteLoginAnswer,
  ) => Promise<void>;
  openBot: (id: string, name: string) => void;
  openComputer: (id: string, name: string) => void;
  previewDocumentArtifact: (target: DocumentArtifactPreviewTarget) => void;
  previewImage: (target: ImageArtifactPreviewTarget) => void;
  jump: (messageId: string) => void;
  openChain?: (messageId: string) => void;
  dismissChoice: (messageId: string, question: string) => void;
  layout: (messageId: string, y: number, index: number) => void;
};

type MessageRowProps = {
  helperExpanded: boolean;
  onSelectHelper: (helper: SubagentSelection | null) => void;
  pageCards: ReadonlyMap<string, string>;
  artifactDescriptions: ReadonlyMap<string, string>;
  message: MobileMessage;
  repliedBlocks?: ReadonlySet<MessageBlock>;
  groupReplyTimes?: ReadonlyMap<string, string>;
  actions: MessageRowActions;
  botId?: string;
  memberGrant?: string;
  sharedChat?: boolean;
  bubbleBotId: string;
  groupId?: string;
  botName?: string;
  bots: MobileBot[];
  members?: MobileSnapshot["members"];
  readOnly: boolean;
  onCall: boolean;
  canSpeak: boolean;
  showToolActivity: boolean;
  canAnswer: boolean;
  modelConnected?: boolean;
  delegatedApprovals?: DelegatedApproval[];
  onAnswerDelegated: (approval: DelegatedApproval, action: string) => Promise<void>;
  highlighted: boolean;
  separator: boolean;
  replyAuthor: string;
  replyFallbackText?: string;
  messageReactions?: ReadonlyMap<MessageReaction, number>;
  activityBotId?: string;
  activityColor?: string;
  activityStatus?: MobileBot["status"];
  inGroup: boolean;
  windowWidth: number;
  enableJump: boolean;
  index: number;
  isLatestBotMessage?: boolean;
};

export const MessageRow = memo(function MessageRow({
  helperExpanded,
  onSelectHelper,
  pageCards,
  artifactDescriptions,
  message,
  actions,
  botId,
  memberGrant,
  sharedChat,
  bubbleBotId,
  groupId,
  botName,
  bots,
  members,
  readOnly,
  onCall,
  canSpeak,
  showToolActivity,
  canAnswer,
  modelConnected,
  delegatedApprovals,
  onAnswerDelegated,
  highlighted,
  separator,
  replyAuthor,
  replyFallbackText,
  messageReactions,
  repliedBlocks,
  groupReplyTimes,
  activityBotId,
  activityColor,
  activityStatus,
  inGroup,
  windowWidth,
  enableJump,
  index,
  isLatestBotMessage,
}: MessageRowProps) {
  const tokens = useMobileTokens();
  const stopTarget = !readOnly && subagentStopTarget(message);
  const colorScheme = useResolvedAppearance();
  const { t, locale } = useI18n();
  const menuVersion = useMemo(
    () => ({}),
    [message, readOnly, onCall, canAnswer, canSpeak, memberGrant],
  );
  const currentMenuVersion = useRef<typeof menuVersion | null>(null);
  useLayoutEffect(() => {
    currentMenuVersion.current = menuVersion;
    return () => {
      currentMenuVersion.current = null;
    };
  }, [menuVersion]);
  const menuActive = useRef(true);
  const creatingPage = useRef(false);
  const replyPageNonce = useRef<string | null>(null);
  const closeMenu = useRef<(() => void) | null>(null);
  useEffect(() => {
    closeMenu.current?.();
  }, [menuVersion]);
  useFocusEffect(
    useCallback(() => {
      menuActive.current = true;
      return () => {
        menuActive.current = false;
        closeMenu.current?.();
      };
    }, []),
  );
  const artifactTarget = useMemo<MobileArtifactTarget | undefined>(
    () => (groupId ? { groupId } : botId ? { botId } : undefined),
    [botId, groupId],
  );
  const onChoiceDismissed = useCallback(
    (question: string) => actions.dismissChoice(message.id, question),
    [actions, message.id],
  );
  const [previewBounds, setPreviewBounds] = useState<{ top: number; height: number } | null>(null);
  const onLayout = useMemo(
    () =>
      enableJump
        ? (event: LayoutChangeEvent) => {
            const { y, height } = event.nativeEvent.layout;
            actions.layout(message.id, y, index);
            setPreviewBounds((previous) =>
              previous?.top === y && previous.height === height ? previous : { top: y, height },
            );
          }
        : undefined,
    [actions, message.id, enableJump, index],
  );
  const { actionProps, menu, onMenuAction } = useMemo<{
    actionProps: MessageActionProps;
    menu: ReturnType<typeof buildMessageContextMenu>;
    onMenuAction: (id: string) => void;
  }>(() => {
    const menuOwner = captureMobileScope();
    const menuIsCurrent = () =>
      menuActive.current &&
      currentMenuVersion.current === menuVersion &&
      AppState.currentState === "active" &&
      isMobileScopeCurrent(menuOwner);
    const messageText = selectableMobileMessageText(message);
    const includeReply =
      !readOnly && (!message.id.startsWith("subagent:") || Boolean(replyableSubagent(message)));
    const includeQuote =
      !readOnly &&
      !message.id.startsWith("subagent:") &&
      !message.id.startsWith("progress:") &&
      quotableMessageSegments(message.role, message.blocks).length > 0;
    const includeReact = !readOnly && canReactToThreadMessage(message);
    // The call already reads replies aloud; a second voice would talk over it.
    const includeSpeak =
      canSpeak && message.role === "bot" && !onCall && Boolean(blockText(message));
    const includeSelect = messageText.trim().length > 0;
    const guardAction = (action: () => void) => () => {
      if (menuIsCurrent()) action();
    };
    const reply = guardAction(() => actions.reply(message));
    const quote = guardAction(() => actions.quote(message));
    const speakMessage = guardAction(() => actions.speak(message));
    const select = guardAction(() =>
      actions.select(
        message.role === "user" ? messageText : selectableTextFromMarkdown(messageText),
      ),
    );
    const copy = guardAction(() => {
      const text = copyableMobileMessageText(message);
      if (text) void Clipboard.setStringAsync(text).catch(() => undefined);
    });
    const blocks = !readOnly && artifactTarget ? replyPageBlocks(message) : [];
    const includeCharts = blocks.some((block) => block.kind === "chart");
    const page = guardAction(() => {
      if (!artifactTarget || creatingPage.current) return;
      Alert.alert(
        t("Create a private page?"),
        includeCharts
          ? t(
              "The page will include this reply’s text and charts. Anyone you share it with can inspect all chart data, including hidden columns.",
            )
          : t("Only this reply’s text will be copied. Files and other messages stay in the chat."),
        [
          { text: t("Cancel"), style: "cancel" },
          {
            text: t("Create page"),
            onPress: guardAction(() => {
              if (creatingPage.current) return;
              creatingPage.current = true;
              const clientNonce = replyPageNonce.current ?? newClientNonce();
              replyPageNonce.current = clientNonce;
              void createReplyPage(
                {
                  ...artifactTarget,
                  memberGrant,
                  messageId: message.id,
                  includeCharts,
                  clientNonce,
                },
                menuIsCurrent,
              )
                .then(({ id }) => {
                  if (!menuIsCurrent()) return;
                  router.push({ pathname: "/page", params: { pageId: id, share: "1" } });
                  replyPageNonce.current = null;
                })
                .catch((error) => {
                  if (error instanceof Error && "status" in error && error.status === 409)
                    replyPageNonce.current = null;
                  if (menuIsCurrent()) Alert.alert(t("Could not create page"));
                })
                .finally(() => {
                  creatingPage.current = false;
                });
            }),
          },
        ],
      );
    });
    const pageAction = {
      name: "page",
      text: t("Share as page"),
      onPress: page,
      icon: "share-outline" as const,
    };
    const react = (reaction: MessageReaction) => {
      if (menuIsCurrent()) actions.react(message, reaction);
    };
    const menuActions = [
      ...(includeReply ? [{ name: "reply", text: t("Reply"), onPress: reply }] : []),
      ...(includeQuote ? [{ name: "quote", text: t("Quote"), onPress: quote }] : []),
      ...(includeReact
        ? [
            {
              name: "react",
              text: t("React"),
              onPress: guardAction(() =>
                presentMessageActionSheet({
                  isCurrent: menuIsCurrent,
                  cancel: t("Cancel"),
                  more: t("More"),
                  colorScheme,
                  actions: MESSAGE_REACTIONS.map((emoji) => ({
                    text: emoji,
                    onPress: () => react(emoji),
                  })),
                }),
              ),
            },
          ]
        : []),
      ...(includeSpeak ? [{ name: "speak", text: t("Speak message"), onPress: speakMessage }] : []),
      ...(includeSelect ? [{ name: "select", text: t("Select text"), onPress: select }] : []),
      { name: "copy", text: t("Copy"), onPress: copy },
      ...(blocks.length ? [pageAction] : []),
    ];
    const menu = buildMessageContextMenu({
      labels: {
        reply: t("Reply"),
        copy: t("Copy"),
        page: pageAction.text,
        react: t("React"),
        quote: t("Quote"),
        speak: t("Speak message"),
        select: t("Select text"),
      },
      reactions: MESSAGE_REACTIONS,
      include: {
        reply: includeReply,
        quote: includeQuote,
        page: blocks.length > 0,
        react: includeReact,
        speak: includeSpeak,
        select: includeSelect,
      },
    });
    const openSheet = (event: GestureResponderEvent) => {
      if (!menuIsCurrent()) return;
      const owner = captureMobileScope();
      const version = menuVersion;
      closeMenu.current?.();
      closeMenu.current = presentMessageMenu({
        isCurrent: () =>
          menuActive.current &&
          currentMenuVersion.current === version &&
          AppState.currentState === "active" &&
          isMobileScopeCurrent(owner),
        anchor: { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY },
        reactions: includeReact
          ? MESSAGE_REACTIONS.map((emoji) => ({ emoji, onPress: () => react(emoji) }))
          : [],
        groups: [
          [
            ...(includeReply
              ? [
                  {
                    name: "reply",
                    text: t("Reply"),
                    icon: "arrow-undo-outline" as const,
                    onPress: reply,
                  },
                ]
              : []),
            ...(includeQuote
              ? [
                  {
                    name: "quote",
                    text: t("Quote"),
                    icon: "chatbox-ellipses-outline" as const,
                    onPress: quote,
                  },
                ]
              : []),
          ],
          [
            { name: "copy", text: t("Copy"), icon: "copy-outline" as const, onPress: copy },
            ...(blocks.length ? [pageAction] : []),
            ...(includeSelect
              ? [
                  {
                    name: "select",
                    text: t("Select text"),
                    icon: "text-outline" as const,
                    onPress: select,
                  },
                ]
              : []),
            ...(includeSpeak
              ? [
                  {
                    name: "speak",
                    text: t("Speak message"),
                    icon: "volume-high-outline" as const,
                    onPress: speakMessage,
                  },
                ]
              : []),
          ],
        ],
      });
    };
    return {
      menu,
      onMenuAction: (id) => {
        if (!menuIsCurrent()) return;
        const reaction = messageMenuReaction(id);
        if (
          includeReact &&
          reaction &&
          (MESSAGE_REACTIONS as readonly string[]).includes(reaction)
        ) {
          react(reaction as MessageReaction);
          return;
        }
        menuActions.find((action) => action.name === id)?.onPress();
      },
      actionProps: {
        onLongPress: Platform.OS === "ios" ? undefined : openSheet,
        accessibilityActions: menuActions.map((action) => ({
          name: action.name,
          label: action.text,
        })),
        onAccessibilityAction: (event) => {
          if (!menuIsCurrent()) return;
          menuActions.find((action) => action.name === event.nativeEvent.actionName)?.onPress();
        },
      },
    };
  }, [
    message,
    actions,
    readOnly,
    onCall,
    canSpeak,
    colorScheme,
    t,
    locale,
    menuVersion,
    memberGrant,
    artifactTarget,
  ]);
  const toolOnly = showToolActivity && message.blocks.every(isToolActivityBlock);
  const ownMessage = isOwnThreadMessage(message);
  const firstBlock = message.blocks[0];
  const helperReply =
    message.role === "user" && firstBlock?.kind === "text" && firstBlock.subagentReply;
  const delivery = message.messagingDelivery;
  const deliveryLabel =
    delivery &&
    t(
      {
        sending: "Sending to channel",
        accepted: "Accepted by channel",
        delivered: "Delivered to channel",
        partial_failure: "Partially sent to channel",
        failed: "Could not send to channel",
        unknown: "Channel delivery unconfirmed",
      }[delivery.state],
    );
  const deliveryDetail =
    delivery?.reason === "reply_window_closed"
      ? t("Ask the recipient to send a new WhatsApp message before replying.")
      : delivery?.reason === "attachment_unavailable"
        ? t("An attachment could not be sent.")
        : undefined;
  return (
    <View
      key={message.id}
      onLayout={onLayout}
      style={{
        backgroundColor: highlighted ? tokens.muted : undefined,
        marginTop: 12,
        width: "100%",
      }}
    >
      {separator ? <TimeSeparator createdAt={message.createdAt} /> : null}
      <View
        style={{
          width: "100%",
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          justifyContent: ownMessage ? "flex-end" : "flex-start",
        }}
      >
        {activityBotId ? (
          <View>
            <BotAvatar
              color={activityColor ?? tokens.mutedForeground}
              identity={activityBotId}
              size={inGroup ? 20 : 28}
              status={activityStatus}
            />
          </View>
        ) : null}
        <View
          style={{
            width: isCenteredAgentEvent(message.blocks) ? "100%" : undefined,
            maxWidth: isCenteredAgentEvent(message.blocks)
              ? "100%"
              : activityBotId
                ? undefined
                : "90%",
            flex: activityBotId ? 1 : undefined,
            flexShrink: 1,
          }}
        >
          {message.teammate ? (
            <Text
              style={{
                fontSize: 12.5,
                color: tokens.mutedForeground,
                fontWeight: "600",
                marginBottom: 4,
              }}
            >
              {message.teammate}
            </Text>
          ) : null}
          {activityBotId && botName ? (
            <Text
              style={{
                color: speakerColorFor(bots, members, activityBotId) ?? tokens.mutedForeground,
                fontSize: 12.5,
                fontWeight: "600",
                marginBottom: 4,
              }}
            >
              {botName}
            </Text>
          ) : null}
          {helperReply ? (
            <Text
              numberOfLines={1}
              style={{ fontSize: 12, color: tokens.mutedForeground, marginBottom: 4 }}
            >
              ↪ {helperReply.name}
            </Text>
          ) : isPeerReceiptBlocks(message.blocks) ? null : (
            <ReplyLine
              threadTarget={artifactTarget}
              targetId={message.replyToMessageId}
              quote={message.replyQuote}
              preview={message.replyPreview}
              author={replyAuthor}
              fallbackText={replyFallbackText}
              onJump={actions.jump}
              onOpenReplyChain={
                !readOnly && actions.openChain ? () => actions.openChain?.(message.id) : undefined
              }
            />
          )}
          <MessageContextMenu
            actions={toolOnly ? [] : menu}
            stretch={canAnswer && message.blocks.some(pendingChoiceMode)}
            maxWidth={
              isCenteredAgentEvent(message.blocks)
                ? windowWidth - 40
                : activityBotId
                  ? windowWidth - 40 - (inGroup ? 28 : 36)
                  : (windowWidth - 40) * 0.9
            }
            colorScheme={colorScheme}
            onAction={onMenuAction}
            onLongPress={actionProps.onLongPress}
          >
            <ThreadReadOnlyContext.Provider value={readOnly}>
              <NewestPageCards.Provider value={pageCards}>
                <PagePreviewRowBounds.Provider value={previewBounds}>
                  <MessageBubble
                    showToolActivity={showToolActivity}
                    helperExpanded={helperExpanded}
                    onSelectHelper={onSelectHelper}
                    artifactDescriptions={artifactDescriptions}
                    onStopSubagent={stopTarget ? () => actions.stopSubagent(stopTarget) : undefined}
                    onReplySubagent={
                      !readOnly && replyableSubagent(message)
                        ? () => actions.reply(message)
                        : undefined
                    }
                    botId={bubbleBotId}
                    memberGrant={memberGrant}
                    sharedChat={sharedChat}
                    groupId={groupId}
                    message={message}
                    repliedBlocks={repliedBlocks}
                    groupReplyTimes={groupReplyTimes}
                    botName={botName}
                    bots={bots}
                    members={members}
                    canAnswer={canAnswer}
                    modelConnected={modelConnected}
                    onAnswer={actions.answer}
                    onOpenBot={actions.openBot}
                    onOpenComputer={actions.openComputer}
                    onChoiceDismissed={onChoiceDismissed}
                    onPreviewDocumentArtifact={actions.previewDocumentArtifact}
                    onPreviewImage={actions.previewImage}
                    actionProps={actionProps}
                    isLatestBotMessage={isLatestBotMessage}
                    revealExpanded={highlighted}
                  />
                </PagePreviewRowBounds.Provider>
              </NewestPageCards.Provider>
            </ThreadReadOnlyContext.Provider>
          </MessageContextMenu>
          {message.cancelledActions?.length ? (
            <Text
              style={{
                color: tokens.mutedForeground,
                fontSize: 12,
                marginTop: 4,
                textAlign: "right",
              }}
            >
              {t("Stopped")}
              {message.cancelledActions.map(({ effectId, state }) => (
                <Text key={effectId}>
                  {" · "}
                  {state === "succeeded"
                    ? t("Action completed")
                    : state === "failed"
                      ? t("Action failed")
                      : t("Result unconfirmed")}
                </Text>
              ))}
            </Text>
          ) : null}
          {deliveryLabel ? (
            <Text
              testID="message-channel-delivery"
              accessibilityRole={deliveryDetail ? "button" : undefined}
              onPress={
                deliveryDetail ? () => Alert.alert(deliveryLabel, deliveryDetail) : undefined
              }
              style={{ color: tokens.mutedForeground, fontSize: 12, marginTop: 4 }}
            >
              {deliveryLabel}
            </Text>
          ) : null}
          {delegatedApprovals?.map((approval) => (
            <View
              key={approval.effectId}
              testID="delegated-approval"
              style={{ gap: 6, marginTop: 8 }}
            >
              <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                {approval.botName}
              </Text>
              <ChoiceAskCard
                ask={approval.block}
                canAnswer={!readOnly && approval.state === "pending"}
                onAnswer={(action) => onAnswerDelegated(approval, action)}
              />
              {approval.state === "inactive" && approval.block.status === "answered" ? (
                <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                  {t("No longer active")}
                </Text>
              ) : null}
              {approval.state === "failed" ||
              approval.state === "unknown" ||
              (approval.state === "succeeded" && !approval.receiptUrl) ? (
                <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                  {approval.state === "failed"
                    ? t("Action failed")
                    : approval.state === "unknown"
                      ? t("Result unconfirmed")
                      : t("Action completed")}
                </Text>
              ) : null}
              {approval.receiptUrl ? (
                <Text
                  accessibilityRole="link"
                  style={{ color: tokens.foreground, fontSize: 13 }}
                  onPress={() => void Linking.openURL(approval.receiptUrl!).catch(() => undefined)}
                >
                  {t("View result")}
                </Text>
              ) : null}
              <Text
                accessibilityRole="link"
                style={{ color: tokens.mutedForeground, fontSize: 13 }}
                onPress={() => actions.openBot(approval.botId, approval.botName)}
              >
                {t("View execution chat")}
              </Text>
            </View>
          ))}
          {messageReactions ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 4,
                marginTop: 4,
                justifyContent: ownMessage ? "flex-end" : "flex-start",
              }}
            >
              {[...messageReactions].map(([emoji, count]) => (
                <Text
                  key={emoji}
                  style={{
                    color: tokens.foreground,
                    backgroundColor: tokens.muted,
                    borderColor: tokens.border,
                    borderWidth: 1,
                    borderRadius: 16,
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                    fontSize: 13,
                  }}
                >
                  {emoji}
                  {count > 1 ? ` ${count}` : ""}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
});
