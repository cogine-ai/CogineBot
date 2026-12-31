import type { PageTextContext } from "@rakazo/contracts";
import { isCollapsibleLongBotMessage } from "@rakazo/core";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { MobileMessage } from "../../lib/api";
import { blockText } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import { useResolvedAppearance } from "../../lib/native";
import { MessageCaption } from "../message-caption";
import type { MessageActionProps } from "./MessageRow";

export function CollapsibleBotCaption({
  role,
  text,
  pageContext,
  isStreaming,
  isLatestBotMessage,
  revealExpanded,
}: {
  role: MobileMessage["role"];
  text: string;
  pageContext?: PageTextContext;
  isStreaming: boolean;
  isLatestBotMessage?: boolean;
  revealExpanded?: boolean;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const { t } = useI18n();
  const collapsible =
    role === "bot" &&
    isCollapsibleLongBotMessage(text, {
      isLatest: isLatestBotMessage,
      isStreaming,
    });
  const [expanded, setExpanded] = useState(Boolean(revealExpanded));
  useEffect(() => {
    if (revealExpanded) setExpanded(true);
  }, [revealExpanded]);
  const collapsed = collapsible && !expanded;
  const caption = (
    <MessageCaption
      role={role}
      text={text}
      pageContext={pageContext}
      tokens={tokens}
      colorScheme={colorScheme}
      streaming={isStreaming}
    />
  );
  if (!collapsible) return caption;
  return (
    <View>
      <View
        testID="collapsible-bot-text"
        style={collapsed ? { maxHeight: 280, overflow: "hidden" } : undefined}
      >
        {caption}
      </View>
      <Pressable
        testID="toggle-long-bot-message"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={(event) => {
          event.stopPropagation?.();
          setExpanded((value) => !value);
        }}
        style={{
          marginTop: 8,
          alignSelf: "flex-start",
          borderRadius: 999,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
          paddingHorizontal: 10,
          paddingVertical: 4,
        }}
      >
        <Text
          style={{
            color: collapsed ? tokens.foreground : tokens.mutedForeground,
            fontSize: 12.5,
            fontWeight: "600",
          }}
        >
          {collapsed ? t("Show full message") : t("Show less")}
        </Text>
      </Pressable>
    </View>
  );
}

export function MessageTextCard({
  message,
  actionProps,
  isLatestBotMessage,
  revealExpanded,
}: {
  message: MobileMessage;
  actionProps: MessageActionProps;
  isLatestBotMessage?: boolean;
  revealExpanded?: boolean;
}) {
  const tokens = mobileTokens();
  const contentText = blockText(message);
  const { t } = useI18n();
  const notice =
    message.role === "bot"
      ? message.blocks.find((block) => block.kind === "text" && block.ownerNotice)
      : undefined;
  const kind = notice?.kind === "text" ? notice.ownerNotice : undefined;
  const label = kind
    ? {
        decide: t("Needs you"),
        ready: t("Ready to check"),
        stuck: t("Stuck"),
        proposal: t("Proposal"),
      }[kind]
    : null;
  const labelColor =
    kind === "ready"
      ? tokens.success
      : kind === "decide" || kind === "stuck"
        ? tokens.warning
        : tokens.mutedForeground;
  if (!contentText) return null;
  return (
    <Pressable
      {...actionProps}
      style={{
        flexShrink: 1,
        minWidth: 0,
        maxWidth: "100%",
        backgroundColor: message.role === "user" ? tokens.secondary : tokens.muted,
        padding: 12,
        borderRadius: 20,
      }}
    >
      {label ? (
        <Text style={{ color: labelColor, fontSize: 12, fontWeight: "600", marginBottom: 4 }}>
          {label}
        </Text>
      ) : null}
      <CollapsibleBotCaption
        role={message.role}
        text={contentText}
        pageContext={
          message.blocks.flatMap((block) =>
            block.kind === "text" && block.pageContext ? [block.pageContext] : [],
          )[0]
        }
        isStreaming={message.id.startsWith("progress:")}
        isLatestBotMessage={isLatestBotMessage}
        revealExpanded={revealExpanded}
      />
    </Pressable>
  );
}
