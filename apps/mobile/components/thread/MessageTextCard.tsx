import { Pressable } from "react-native";
import type { MobileMessage } from "../../lib/api";
import { blockText } from "../../lib/api";
import { mobileTokens } from "../../lib/appearance";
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
