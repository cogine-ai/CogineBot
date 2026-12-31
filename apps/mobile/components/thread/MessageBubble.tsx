import { ChatMarkdown } from "@rakazo/chat-ui/native";
import type { MessageBlock, WebsiteLoginAnswer } from "@rakazo/contracts";
import type { SubagentSelection } from "@rakazo/core";
import {
  askUserBatchQuestions,
  cloudAgentHttpsUrl,
  formatFileSize,
  isApprovalAskBlock,
  modelConnectionPrompt,
  peerReceiptStatus,
  pendingRoutineOffer,
  selectSubagent,
  subagentPreview,
} from "@rakazo/core";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { memo, useRef, useState } from "react";
import {
  Alert,
  Button,
  Linking,
  Platform,
  Pressable,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../../lib/api";
import { messagingProviderLabel, rpc, selectedSpaceId } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
import type { MobileArtifactTarget } from "../../lib/artifact-open";
import { openMobileArtifact } from "../../lib/artifact-open";
import { newClientNonce } from "../../lib/client-nonce";
import { documentPreviewType } from "../../lib/document-artifact";
import { t, useI18n } from "../../lib/i18n";
import { isInlineImageMimeType } from "../../lib/inline-image";
import {
  messageCardSegments,
  messagePresentationSegments,
  threadCardWidth,
} from "../../lib/message-presentation";
import { useResolvedAppearance } from "../../lib/native";
import { useThreadReadOnly } from "../../lib/thread-read-only";
import { errorText } from "../../lib/user-error";
import { AppConnectCard } from "../AppConnectCard";
import { BotAvatar } from "../bot-avatar";
import { BotSettingsCard } from "../bot-settings-card";
import { ChoiceCard } from "../ChoiceCard";
import { ComputerCard } from "../ComputerCard";
import type { DocumentArtifactPreviewTarget } from "../document-artifact-preview";
import { HistorySourcesCard } from "../history-sources-card";
import type { ImageArtifactPreviewTarget } from "../image-artifact-viewer";
import { InlineImageAttachment } from "../inline-image-attachment";
import { McpApprovalCard } from "../McpApprovalCard";
import { NativeSymbol } from "../native-symbol";
import { PageCard } from "../pages/page-card";
import { PeerPrivacyLabel } from "../peer-privacy-label";
import { Chevron } from "../row-accessories";
import { AskBatchCard, AskBlock, ChoiceAskCard } from "./AskBlock";
import { ChartCard } from "./ChartCard";
import type { MessageActionProps } from "./MessageRow";
import { CollapsibleBotCaption, MessageTextCard } from "./MessageTextCard";
import { memberName } from "./message-speaker";
import { RoutineOfferCard } from "./RoutineOfferCard";
import { ToolActivity } from "./ToolActivity";
import { UsageCheckCard } from "./UsageCheckCard";

function collaborationDeliveryLabel(
  status: ReturnType<typeof peerReceiptStatus>,
  replied = false,
  repliedAt?: string,
): string | undefined {
  if (status === "policy_disabled") return t("Automatic collaboration stopped");
  if (status === "outcome_unknown") return t("Result unknown");
  if (repliedAt) {
    const date = new Date(repliedAt);
    const time = [date.getHours(), date.getMinutes()]
      .map((v) => String(v).padStart(2, "0"))
      .join(":");
    const receipt = t("Replied {time}", { time });
    return status === "waiting_peer" ? [receipt, t("Waiting for next reply")].join(" · ") : receipt;
  }
  if (replied) return t("Replied");
  if (status === "waiting_peer") return t("Waiting…");
  if (status === "completed") return t("Done");
  return undefined;
}

type MessageBubbleProps = {
  showToolActivity: boolean;
  helperExpanded: boolean;
  onSelectHelper: (helper: SubagentSelection | null) => void;
  onReplySubagent?: () => void;
  onStopSubagent?: () => Promise<void>;
  artifactDescriptions: ReadonlyMap<string, string>;
  botId: string;
  botName?: string;
  memberGrant?: string;
  sharedChat?: boolean;
  bots: MobileBot[];
  groupId?: string;
  message: MobileMessage;
  repliedBlocks?: ReadonlySet<MessageBlock>;
  groupReplyTimes?: ReadonlyMap<string, string>;
  members?: MobileSnapshot["members"];
  canAnswer: boolean;
  modelConnected?: boolean;
  onAnswer: (
    message: MobileMessage,
    answer: string,
    username?: string,
    login?: WebsiteLoginAnswer,
  ) => Promise<void>;
  onOpenBot: (botId: string, name: string) => void;
  onOpenComputer: (botId: string, name: string) => void;
  onChoiceDismissed?: (question: string) => void;
  onPreviewDocumentArtifact: (target: DocumentArtifactPreviewTarget) => void;
  onPreviewImage: (target: ImageArtifactPreviewTarget) => void;
  actionProps: MessageActionProps;
  isLatestBotMessage?: boolean;
  revealExpanded?: boolean;
};

export const MessageBubble = memo(function MessageBubble(props: MessageBubbleProps) {
  const { message, groupId, botId, modelConnected } = props;
  const { t } = useI18n();
  const router = useRouter();
  const tokens = mobileTokens();
  const readOnly = useThreadReadOnly();
  const [sendingSetup, setSendingSetup] = useState(false);
  const setupNonce = useRef<string>(undefined);
  const actions =
    message.role === "bot" && !groupId
      ? message.blocks
          .filter((block) => block.kind === "first_run_action")
          .map((block) => block.action)
      : [];
  const [report] = message.blocks;
  if (
    message.role === "bot" &&
    message.blocks.length === 1 &&
    report?.kind === "text" &&
    report.usageCheck
  ) {
    return (
      <Pressable {...props.actionProps}>
        <UsageCheckCard check={report.usageCheck} />
      </Pressable>
    );
  }
  if (actions.length === 0) {
    const offer =
      !readOnly && !groupId && message.role === "bot" && message.botId === botId
        ? pendingRoutineOffer(message.blocks)
        : undefined;
    const spaceId = offer
      ? (props.bots.find((bot) => bot.id === botId)?.spaceId ?? selectedSpaceId())
      : undefined;
    if (offer && spaceId && botId)
      return (
        <View style={{ gap: 10, width: "100%" }}>
          <MessageBubbleContent {...props} />
          <RoutineOfferCard
            key={message.id}
            botId={botId}
            spaceId={spaceId}
            messageId={message.id}
            offer={offer}
          />
        </View>
      );
    return <MessageBubbleContent {...props} />;
  }

  const welcome = actions.includes("chief_welcome");
  const t3 = welcome || actions.includes("connect_t3");
  const model = actions.includes("connect_model");
  const sourceText = welcome
    ? "I’m Chief. I can bring in bots that do real engineering work with you:\n\n**Product** turns your idea into a spec.\n\n**Coding** writes the code through T3 Code on this computer.\n\n**Testing** runs it and tells you what breaks.\n\nTell me what you’re building and I’ll set them up."
    : "I need T3 Code to work on your code. Connect it here and I’ll pick this up.";
  const blocks = message.blocks
    .filter(
      (block) =>
        block.kind !== "first_run_action" &&
        !(model && modelConnected && block.kind === "text" && block.text === modelConnectionPrompt),
    )
    .map((block) =>
      block.kind === "text" &&
      ((t3 && block.text === sourceText) || (model && block.text === modelConnectionPrompt))
        ? { ...block, text: t(block.text) }
        : block,
    );

  return (
    <View style={{ gap: 8, width: "100%" }}>
      <MessageBubbleContent {...props} message={{ ...message, blocks }} />
      {t3 && (
        <Text style={{ color: tokens.mutedForeground }}>
          {t("Open CogineBot on the computer running T3 Code.")}
        </Text>
      )}
      {model &&
        (modelConnected ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }} accessible>
            <NativeSymbol
              ios="checkmark.circle"
              android="checkmark-circle-outline"
              size={15}
              color={tokens.success}
            />
            <Text style={{ color: tokens.success, fontWeight: "500" }}>{t("Model connected")}</Text>
          </View>
        ) : (
          <Button
            title={t("Connect a model")}
            disabled={readOnly}
            onPress={() => router.push("/(settings)/models")}
          />
        ))}
      {welcome && !readOnly && (
        <Button
          title={t("Set up the team")}
          disabled={sendingSetup}
          onPress={() => {
            setSendingSetup(true);
            setupNonce.current ??= newClientNonce();
            void rpc<{ modelRequired?: true }>("threads/send", {
              botId: message.botId ?? botId,
              clientNonce: setupNonce.current,
              text: t("Set up the product, coding and testing bots"),
            })
              .then((sent) => {
                if (sent.modelRequired) setupNonce.current = undefined;
              })
              .catch((error) =>
                Alert.alert(
                  t("Failed to send message"),
                  errorText(error, t("Failed to send message")),
                ),
              )
              .finally(() => setSendingSetup(false));
          }}
        />
      )}
    </View>
  );
});

function MessageBubbleContent(props: MessageBubbleProps) {
  const { message, actionProps, showToolActivity } = props;
  const segments = messageCardSegments(
    message.blocks,
    showToolActivity,
    Boolean(message.botId ?? props.botId),
  );
  const first = segments[0];
  if (!first) return null;
  if (segments.length === 1 && first.kind === "content") {
    return (
      <MessagePart
        {...props}
        message={
          first.blocks.length === message.blocks.length
            ? message
            : { ...message, blocks: first.blocks }
        }
      />
    );
  }
  const live = message.id.startsWith("progress:");
  return (
    <View style={{ gap: 8, width: "100%" }}>
      {segments.map((segment, index) =>
        segment.kind === "steps" ? (
          <ToolActivity
            key={`${message.id}-tools-${index}-${live}`}
            block={segment.block}
            live={live}
          />
        ) : segment.kind === "chart" ? (
          <ChartCard
            key={`${message.id}-chart-${index}`}
            block={segment.block}
            actionProps={actionProps}
          />
        ) : (
          <MessagePart
            key={`${message.id}-part-${index}`}
            {...props}
            message={{ ...message, blocks: segment.blocks }}
          />
        ),
      )}
    </View>
  );
}

function MessagePart({
  helperExpanded,
  onSelectHelper,
  onReplySubagent,
  onStopSubagent,
  artifactDescriptions,
  botId,
  botName,
  memberGrant,
  sharedChat,
  bots,
  groupId,
  message,
  repliedBlocks,
  groupReplyTimes,
  members,
  canAnswer,
  onAnswer,
  onOpenBot,
  onOpenComputer,
  onChoiceDismissed,
  onPreviewDocumentArtifact,
  onPreviewImage,
  actionProps,
  isLatestBotMessage,
  revealExpanded,
}: MessageBubbleProps) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const { t } = useI18n();
  const router = useRouter();
  const readOnly = useThreadReadOnly();
  const [peerExpanded, setPeerExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);

  const artifactTarget: MobileArtifactTarget = groupId ? { groupId } : { botId };
  const cardBotId = message.botId ?? botId;

  const computerBotId = message.botId ?? (groupId ? undefined : botId);
  const appConnectBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "app_connect" }> =>
      block.kind === "app_connect",
  );
  const mcpApprovalBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "mcp_approval" }> =>
      block.kind === "mcp_approval",
  );
  const botSettingsAsk = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "ask" }> =>
      block.kind === "ask" && block.botSettings !== undefined,
  );
  if (botSettingsAsk)
    return (
      <BotSettingsCard
        block={botSettingsAsk}
        canAnswer={canAnswer}
        onAnswer={(answer) => onAnswer(message, answer)}
      />
    );
  const ask = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "ask" }> =>
      block.kind === "ask" && !isApprovalAskBlock(block) && !block.actions?.length,
  );
  if (ask) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        <AskBlock
          ask={ask}
          actionProps={actionProps}
          canAnswer={canAnswer}
          onAnswer={(answer, username, login) => onAnswer(message, answer, username, login)}
        />
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const hasAttachments = message.blocks.some(
    (block) => block.kind === "file" || block.kind === "image",
  );
  let collaborationReceipt: ReactNode = null;
  const handoff = message.blocks.find((block) => block.kind === "handoff");
  if (handoff) {
    const from = memberName(members, handoff.fromBotId) ?? t("bot");
    const to = memberName(members, handoff.toBotId) ?? t("bot");
    const origin = t("{from} messaged {to}", { from, to });
    const status = collaborationDeliveryLabel(handoff.deliveryStatus);
    collaborationReceipt = (
      <AgentEventLabel
        actionProps={actionProps}
        label={status ? `${origin} · ${status}` : origin}
        detail={handoff.text}
        expanded={peerExpanded}
        onToggle={() => setPeerExpanded((expanded) => !expanded)}
      />
    );
    if (!hasAttachments) return collaborationReceipt;
  }
  const peerMessage = message.blocks.find(
    (
      block,
    ): block is Extract<MessageBlock, { kind: "bot_message_sent" | "bot_message_received" }> =>
      block.kind === "bot_message_sent" || block.kind === "bot_message_received",
  );
  if (peerMessage && !handoff) {
    const sent = peerMessage.kind === "bot_message_sent";
    const peer = sent ? peerMessage.toBotName : peerMessage.fromBotName;
    const peerBotId = sent ? peerMessage.toBotId : peerMessage.fromBotId;
    const origin = sent
      ? t("Messaged {peer}", { peer: peer ?? t("Bot") })
      : t("Message from {peer}", { peer: peer ?? t("Bot") });
    const status = collaborationDeliveryLabel(
      peerReceiptStatus(peerMessage),
      repliedBlocks?.has(peerMessage),
      sent && groupId ? groupReplyTimes?.get(peerBotId) : undefined,
    );
    const label = status ? `${origin} · ${status}` : origin;
    const peerColor =
      bots.find((bot) => bot.id === peerBotId)?.color ??
      members?.find((member) => member.botId === peerBotId)?.color ??
      tokens.mutedForeground;
    // Group receipts must use the actual sender, never the first group member.
    const sender = groupId ? message.botId : botId;
    const open =
      !readOnly && sender && peerBotId
        ? () =>
            router.push({
              pathname: "/peer-chat",
              params: { botId: sender, peerBotId, ...(groupId ? { groupId } : {}) },
            })
        : undefined;
    collaborationReceipt = (
      <Pressable
        {...actionProps}
        accessible
        accessibilityLabel={
          peerMessage.confidential ? `${t("peer.confidential")} · ${label}` : label
        }
        onPress={open}
        accessibilityRole={open ? "button" : undefined}
        style={{
          width: "100%",
          minHeight: open ? 44 : undefined,
          paddingVertical: 4,
          alignItems: "center",
          justifyContent: "flex-start",
          flexDirection: "row",
          gap: 6,
        }}
      >
        <BotAvatar color={peerColor} identity={peerBotId} size={16} />
        {peerMessage.confidential ? <PeerPrivacyLabel color={tokens.mutedForeground} /> : null}
        <Text
          numberOfLines={peerMessage.outcomeUnknown || peerMessage.confidential ? 2 : 1}
          style={{ color: tokens.mutedForeground, fontSize: 13.5, flexShrink: 1 }}
        >
          {label}
        </Text>
        {open ? <Text style={{ color: tokens.mutedForeground }}>›</Text> : null}
      </Pressable>
    );
    if (!hasAttachments) return collaborationReceipt;
  }
  const channelMessage = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "channel_message" }> =>
      block.kind === "channel_message",
  );
  if (channelMessage && !hasAttachments) {
    return (
      <Pressable
        {...actionProps}
        style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
          {messagingProviderLabel(channelMessage.provider, channelMessage.transport)} ·{" "}
          {channelMessage.fromLabel}: {channelMessage.text}
        </Text>
      </Pressable>
    );
  }
  const special = message.blocks.find(
    (block) =>
      block.kind === "subagent" || block.kind === "child_bot" || block.kind === "cloud_agent",
  );
  if (special?.kind === "subagent") {
    const running = special.status === "running";
    const failed = special.status === "failed";
    const stopped = special.status === "stopped";
    const name = special.name || t("subagent");
    const output = special.result || special.progress;
    const preview = subagentPreview(special);
    return (
      <View
        style={{
          width: "90%",
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            {...actionProps}
            accessibilityRole="button"
            accessibilityLabel={`${t("Task details")} · ${name}`}
            accessibilityState={{ expanded: helperExpanded }}
            onPress={() => onSelectHelper(helperExpanded ? null : selectSubagent(message, special))}
            style={{
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              flex: 1,
              gap: 8,
              paddingHorizontal: 14,
              paddingVertical: 12,
            }}
          >
            <View style={{ flex: 1, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    color: tokens.foreground,
                    flexShrink: 1,
                    fontSize: 15,
                    fontWeight: "600",
                  }}
                >
                  {name}
                </Text>
                <Text
                  style={{
                    color: failed
                      ? tokens.destructive
                      : running
                        ? tokens.warning
                        : stopped
                          ? tokens.mutedForeground
                          : tokens.success,
                    fontSize: 13,
                  }}
                >
                  {running
                    ? t("Running")
                    : failed
                      ? t("Failed")
                      : stopped
                        ? t("Stopped")
                        : t("Completed")}
                </Text>
              </View>
              {!helperExpanded && preview ? (
                <Text numberOfLines={1} style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>
                  {preview}
                </Text>
              ) : null}
            </View>
            <Chevron expanded={helperExpanded} />
          </Pressable>
          {onStopSubagent && running ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("Stop")} · ${name}`}
              disabled={stopping}
              onPress={async () => {
                setStopping(true);
                try {
                  await onStopSubagent();
                } finally {
                  setStopping(false);
                }
              }}
              style={{
                minHeight: 44,
                minWidth: 44,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <NativeSymbol
                ios="stop.fill"
                android="stop"
                color={tokens.mutedForeground}
                size={14}
              />
            </Pressable>
          ) : null}
          {onReplySubagent ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("Reply")} · ${name}`}
              onPress={onReplySubagent}
              style={{
                minHeight: 44,
                minWidth: 44,
                paddingEnd: 14,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
              }}
            >
              <NativeSymbol
                ios="arrowshape.turn.up.left"
                android="arrow-undo-outline"
                color={tokens.foreground}
                size={14}
              />
              <Text style={{ color: tokens.foreground, fontSize: 14, fontWeight: "500" }}>
                {t("Reply")}
              </Text>
            </Pressable>
          ) : null}
        </View>
        {helperExpanded ? (
          <View style={{ gap: 12, borderTopWidth: 1, borderTopColor: tokens.border, padding: 14 }}>
            {special.task ? (
              <Text selectable style={{ color: tokens.mutedForeground, fontSize: 14 }}>
                {special.task}
              </Text>
            ) : null}
            {output ? (
              <ChatMarkdown palette={tokens} colorScheme={colorScheme} streaming={running}>
                {output}
              </ChatMarkdown>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }
  if (special?.kind === "cloud_agent") {
    const title = special.title || t("Cloud agent");
    const statusLabel =
      special.status === "running"
        ? t("running")
        : special.status === "finished"
          ? t("finished")
          : special.status === "cancelled"
            ? t("cancelled")
            : t("failed");
    const running = special.status === "running";
    const failed = special.status === "failed" || special.status === "cancelled";
    const prHref = cloudAgentHttpsUrl(special.prUrl);
    const href = prHref ?? cloudAgentHttpsUrl(special.url);
    return (
      <Pressable
        onPress={() => {
          if (href) Linking.openURL(href).catch(() => undefined);
        }}
        testID="cloud-agent-card"
        accessibilityRole={href ? "link" : "text"}
        accessibilityLabel={`${title}: ${statusLabel}`}
        disabled={!href}
        style={{
          width: "90%",
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
          paddingHorizontal: 16,
          paddingVertical: 14,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: tokens.cardForeground, fontSize: 15, fontWeight: "600" }}>
            {title}
          </Text>
          <Text
            style={{
              color: failed ? tokens.destructive : running ? tokens.warning : tokens.success,
              fontSize: 13,
            }}
          >
            {statusLabel}
          </Text>
        </View>
        {prHref ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, fontSize: 14.5 }}>
            {t("Pull request")}
          </Text>
        ) : special.branch ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, fontSize: 13.5 }}>
            {special.branch}
          </Text>
        ) : null}
      </Pressable>
    );
  }
  if (special?.kind === "child_bot") {
    const removed = special.status === "deleted" || special.status === "archived";
    const status = collaborationDeliveryLabel(special.deliveryStatus);
    return (
      <Pressable
        {...actionProps}
        onPress={
          removed ? undefined : () => onOpenBot(special.botId ?? "", special.name ?? t("Bot"))
        }
        style={{
          width: "90%",
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
          paddingHorizontal: 16,
          paddingVertical: 14,
          opacity: removed ? 0.6 : 1,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
            {special.name || t("Bot")}
            {status ? ` · ${status}` : null}
          </Text>
          <Text style={{ color: removed ? tokens.destructive : tokens.success, fontSize: 13 }}>
            {special.status === "archived"
              ? t("archived")
              : special.status === "deleted"
                ? t("deleted")
                : t("bot")}
          </Text>
        </View>
        <Text
          style={{
            color: tokens.mutedForeground,
            marginTop: 8,
            fontSize: 14.5,
            lineHeight: 21,
          }}
        >
          {removed
            ? special.status === "archived"
              ? t("Archived. Chat, memory, and files kept.")
              : t("Removed with chat, computer, and memory.")
            : special.title || t("Opened its thread.")}
        </Text>
      </Pressable>
    );
  }
  const inlineCardCount = appConnectBlocks.length + mcpApprovalBlocks.length;
  if (inlineCardCount > 0 && inlineCardCount === message.blocks.length) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const questions = askUserBatchQuestions(message.blocks);
  if (questions) {
    return (
      <AskBatchCard
        questions={questions}
        canAnswer={canAnswer}
        onAnswer={(answer) => onAnswer(message, answer)}
        actionProps={actionProps}
      />
    );
  }
  const askBlock = message.blocks.find(
    (block) => block.kind === "ask" && Boolean(block.actions?.length),
  );
  if (askBlock?.kind === "ask" && askBlock.actions?.length) {
    const websiteAccessSpaceId =
      bots.find((bot) => bot.id === cardBotId)?.spaceId ?? selectedSpaceId();
    return (
      <View style={{ gap: 8, width: "100%" }}>
        <ChoiceAskCard
          ask={askBlock}
          onManage={readOnly ? undefined : () => router.push("/approvals")}
          onManageWebsiteAccess={
            !readOnly && websiteAccessSpaceId
              ? () =>
                  router.push({
                    pathname: "/space-settings",
                    params: { spaceId: websiteAccessSpaceId },
                  })
              : undefined
          }
          canAnswer={canAnswer}
          onAnswer={(answer) => onAnswer(message, answer)}
          actionProps={actionProps}
        />
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const pageBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "page" }> => block.kind === "page",
  );
  const historyCards = message.blocks.flatMap((block, index) =>
    block.kind === "history_sources" ? [<HistorySourcesCard key={index} block={block} />] : [],
  );
  const attachments = message.blocks.filter(
    (block) => block.kind === "image" || block.kind === "file",
  );
  const caption = message.blocks
    .flatMap((block) => {
      if (block.kind === "channel_message" && block.text) {
        return [
          `${messagingProviderLabel(block.provider, block.transport)} · ${block.fromLabel}: ${block.text}`,
        ];
      }
      return block.kind === "text" && block.text ? [block.text] : [];
    })
    .join("\n");
  if (attachments.length > 0) {
    return (
      <View
        style={{
          maxWidth: "100%",
          borderRadius: 20,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: message.role === "user" ? tokens.secondary : tokens.muted,
          paddingHorizontal: 14,
          paddingVertical: 12,
          gap: 8,
        }}
      >
        {collaborationReceipt}
        {caption ? (
          <CollapsibleBotCaption
            role={message.role}
            text={caption}
            pageContext={
              message.blocks.flatMap((block) =>
                block.kind === "text" && block.pageContext ? [block.pageContext] : [],
              )[0]
            }
            isStreaming={message.id.startsWith("progress:")}
            isLatestBotMessage={isLatestBotMessage}
            revealExpanded={revealExpanded}
          />
        ) : null}
        {pageBlocks.map((block) => (
          <PageCard key={`${block.pageId}:${block.version}`} block={block} messageId={message.id} />
        ))}
        {historyCards}
        {attachments.map((attachment, index) =>
          attachment.kind === "image" ? (
            attachment.artifactId && isInlineImageMimeType(attachment.mimeType) ? (
              <InlineImageAttachment
                key={attachment.artifactId}
                marks={attachment.imageEdits}
                threadTarget={artifactTarget}
                artifactId={attachment.artifactId}
                name={attachment.name ?? t("Image")}
                description={artifactDescriptions.get(attachment.artifactId)}
                mimeType={attachment.mimeType ?? "image/png"}
                labelColor={
                  message.role === "user" ? tokens.secondaryForeground : tokens.foreground
                }
                pressableProps={actionProps}
                onOpen={() =>
                  onPreviewImage({
                    messageId: message.id.includes(":") ? undefined : message.id,
                    marks: attachment.imageEdits,
                    artifactId: attachment.artifactId!,
                    name: attachment.name ?? t("Image"),
                    mimeType: attachment.mimeType ?? "image/png",
                  })
                }
              />
            ) : (
              <Pressable
                {...actionProps}
                key={attachment.artifactId ?? `image-${index}`}
                onPress={() =>
                  attachment.artifactId
                    ? void openMobileArtifact(
                        artifactTarget,
                        attachment.artifactId,
                        attachment.name ?? t("Image"),
                        attachment.mimeType ?? "image/png",
                      ).catch((err) =>
                        Alert.alert(t("Could not open image"), errorText(err, t("Try again."))),
                      )
                    : undefined
                }
              >
                <Text
                  style={{
                    color: message.role === "user" ? tokens.secondaryForeground : tokens.foreground,
                    fontSize: 15,
                  }}
                >
                  🖼 {attachment.name ?? t("Image")}
                  {attachment.artifactId && artifactDescriptions.has(attachment.artifactId)
                    ? ` · ${artifactDescriptions.get(attachment.artifactId)}`
                    : ""}
                </Text>
              </Pressable>
            )
          ) : (
            <Pressable
              {...actionProps}
              key={attachment.artifactId ?? `file-${index}`}
              onPress={() => {
                if (!attachment.artifactId) return;
                const type = documentPreviewType(
                  attachment.name ?? "",
                  attachment.mimeType,
                  Platform.OS,
                );
                const name =
                  attachment.name ?? (type === "text/markdown" ? t("Markdown file") : t("File"));
                if (type) {
                  onPreviewDocumentArtifact({
                    artifactId: attachment.artifactId,
                    name,
                    mimeType: type,
                  });
                  return;
                }
                void openMobileArtifact(
                  artifactTarget,
                  attachment.artifactId,
                  name,
                  attachment.mimeType ?? "text/plain",
                ).catch((err) =>
                  Alert.alert(t("Could not open file"), errorText(err, t("Try again."))),
                );
              }}
            >
              <Text
                style={{
                  color: message.role === "user" ? tokens.secondaryForeground : tokens.foreground,
                  fontSize: 15,
                }}
              >
                📎 {attachment.name ?? t("File")}
                {attachment.artifactId && artifactDescriptions.has(attachment.artifactId)
                  ? ` · ${artifactDescriptions.get(attachment.artifactId)}`
                  : ""}
              </Text>
              {formatFileSize(attachment.size) ? (
                <Text
                  style={{
                    color: tokens.mutedForeground,
                    marginTop: 4,
                    fontSize: 13,
                  }}
                >
                  {formatFileSize(attachment.size)}
                </Text>
              ) : null}
            </Pressable>
          ),
        )}
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const segments = messagePresentationSegments(message.blocks);
  const speaker =
    message.role === "bot" ? (memberName(members, message.botId) ?? botName) : undefined;
  const choiceBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "choice" }> => block.kind === "choice",
  );
  const computerBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "computer" }> => block.kind === "computer",
  );
  return (
    <View style={{ gap: 8, width: "100%" }}>
      {segments.map((segment, index) => (
        <MessageTextCard
          key={`${message.id}-content-${index}`}
          message={{ ...message, blocks: segment.blocks }}
          actionProps={actionProps}
          isLatestBotMessage={isLatestBotMessage}
          revealExpanded={revealExpanded}
        />
      ))}
      {pageBlocks.map((block) => (
        <PageCard key={`${block.pageId}:${block.version}`} block={block} messageId={message.id} />
      ))}
      {historyCards}
      {choiceBlocks.map((block, index) => (
        <ChoiceCard
          key={`choice-${index}`}
          botId={cardBotId}
          block={block}
          onDismissed={onChoiceDismissed ? () => onChoiceDismissed(block.question) : undefined}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
      {message.blocks.map((block) =>
        block.kind === "skill_draft" ? (
          <TaughtSkillCard
            key={block.skillId}
            block={block}
            actionProps={actionProps}
            onOpen={
              !readOnly &&
              !sharedChat &&
              computerBotId &&
              (!memberGrant || (!groupId && botId === computerBotId))
                ? () =>
                    router.push({
                      pathname: "/taught-skill",
                      params: {
                        botId: computerBotId,
                        skillId: block.skillId,
                        ...(memberGrant && { memberGrant }),
                      },
                    })
                : undefined
            }
          />
        ) : null,
      )}
      {computerBlocks.map((block, index) => (
        <ComputerCard
          key={`computer-${index}`}
          block={block}
          onOpen={
            computerBotId ? () => onOpenComputer(computerBotId, speaker ?? t("Bot")) : undefined
          }
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
      {appConnectBlocks.map((block, index) => (
        <AppConnectCard
          key={`${block.provider}-${index}`}
          botId={cardBotId}
          messageId={message.id}
          block={block}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
    </View>
  );
}

function TaughtSkillCard({
  block,
  actionProps,
  onOpen,
}: {
  block: Extract<MessageBlock, { kind: "skill_draft" }>;
  actionProps: MessageActionProps;
  onOpen?: () => void;
}) {
  const { width } = useWindowDimensions();
  const tokens = mobileTokens();
  const { t } = useI18n();
  return (
    <Pressable
      {...actionProps}
      accessibilityRole="button"
      disabled={!onOpen}
      onPress={onOpen}
      style={{
        width: threadCardWidth(width),
        maxWidth: "100%",
        padding: 14,
        borderRadius: 16,
        backgroundColor: tokens.card,
        borderWidth: 1,
        borderColor: tokens.border,
        gap: 6,
      }}
    >
      <Text style={{ fontSize: 13, color: tokens.mutedForeground }}>
        {block.status === "saved" ? t("Taught skill") : t("Draft skill")}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          numberOfLines={2}
          style={{ flex: 1, fontSize: 17, fontWeight: "600", color: tokens.foreground }}
        >
          {block.name || block.goal}
        </Text>
        {onOpen ? (
          <NativeSymbol
            ios="chevron.right"
            android="chevron-forward"
            size={16}
            color={tokens.mutedForeground}
          />
        ) : null}
      </View>
      {block.name && block.name !== block.goal ? (
        <Text numberOfLines={2} style={{ fontSize: 14, color: tokens.mutedForeground }}>
          {block.goal}
        </Text>
      ) : null}
    </Pressable>
  );
}

function AgentEventLabel({
  label,
  detail,
  expanded,
  onToggle,
  actionProps,
}: {
  label: string;
  detail?: string;
  expanded: boolean;
  onToggle: () => void;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const { t } = useI18n();
  return (
    <Pressable
      {...actionProps}
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={expanded ? t("Hide {label}", { label }) : t("Show {label}", { label })}
      style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <NativeSymbol
          ios="arrow.left.arrow.right"
          android="swap-horizontal"
          size={12}
          color={tokens.mutedForeground}
        />
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
          {label}
        </Text>
      </View>
      {expanded && detail ? (
        <View
          style={{
            width: "100%",
            marginTop: 6,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: tokens.border,
            backgroundColor: tokens.card,
            paddingHorizontal: 14,
            paddingVertical: 10,
          }}
        >
          <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
            {detail}
          </ChatMarkdown>
        </View>
      ) : null}
    </Pressable>
  );
}
