import { Pressable, Text } from "react-native";
import type { MobileMessage } from "../../lib/api";
import { blockText } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
import { useResolvedAppearance } from "../../lib/native";
import { MessageCaption } from "../message-caption";
import type { MessageActionProps } from "./MessageRow";

export function MessageTextCard({
  message,
  speaker,
  speakerColor,
  actionProps,
}: {
  message: MobileMessage;
  speaker?: string;
  speakerColor?: string;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const contentText = blockText(message);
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
      {speaker ? (
        <Text
          style={{
            color: speakerColor ?? tokens.mutedForeground,
            fontSize: 12.5,
            fontWeight: "600",
            marginBottom: 4,
          }}
        >
          {speaker}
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
