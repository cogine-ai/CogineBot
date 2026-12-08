import { Pressable, Text } from "react-native";
import type { MobileMessage } from "../../lib/api";
import { blockText } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import { useResolvedAppearance } from "../../lib/native";
import { MessageCaption } from "../message-caption";
import type { MessageActionProps } from "./MessageRow";

export function MessageTextCard({
  message,
  actionProps,
}: {
  message: MobileMessage;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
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
      <MessageCaption
        role={message.role}
        text={contentText}
        pageContext={
          message.blocks.flatMap((block) =>
            block.kind === "text" && block.pageContext ? [block.pageContext] : [],
          )[0]
        }
        tokens={tokens}
        colorScheme={colorScheme}
        streaming={message.id.startsWith("progress:")}
      />
    </Pressable>
  );
}
