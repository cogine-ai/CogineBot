import type { ReplyPreview } from "@rakazo/contracts";
import { replyLabel } from "@rakazo/core";
import { Pressable, Text, View } from "react-native";
import { mobileTokens } from "../lib/appearance";
import type { MobileArtifactTarget } from "../lib/artifact-open";
import { t } from "../lib/i18n";
import { NativeSymbol } from "./native-symbol";
import { ReplyThumbnail } from "./reply-thumbnail";

export function ReplyLine({
  targetId,
  quote,
  preview,
  author,
  fallbackText,
  threadTarget,
  onJump,
  onOpenReplyChain,
}: {
  targetId?: string;
  quote?: string;
  preview?: ReplyPreview | null;
  author: string;
  fallbackText?: string;
  threadTarget?: MobileArtifactTarget;
  onJump?: (id: string) => void;
  onOpenReplyChain?: () => void;
}) {
  if (!targetId && quote == null) return null;
  const unavailable = preview === null || !targetId;
  const text = replyLabel(
    quote,
    preview?.text || (preview?.attachment ? undefined : fallbackText),
    preview?.attachment,
    { photo: t("Photo"), attachment: t("Attachment") },
  );
  const tokens = mobileTokens();
  const showReplies = !unavailable && onOpenReplyChain != null;
  const line = (
    <Pressable
      accessibilityRole={unavailable ? "text" : "button"}
      onPress={
        unavailable
          ? undefined
          : () => {
              if (targetId) onJump?.(targetId);
            }
      }
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        flexShrink: 1,
        marginBottom: showReplies ? 0 : 6,
      }}
    >
      {unavailable ? null : (
        <NativeSymbol
          ios="arrowshape.turn.up.left"
          android="arrow-undo"
          size={12}
          color={tokens.mutedForeground}
        />
      )}
      {unavailable ? null : (
        <ReplyThumbnail attachment={preview?.attachment} threadTarget={threadTarget} />
      )}
      <Text
        numberOfLines={1}
        selectable={false}
        style={{ flexShrink: 1, color: tokens.mutedForeground, fontSize: 12.5 }}
      >
        {unavailable ? t("Original message unavailable") : `${author}: ${text}`}
      </Text>
    </Pressable>
  );
  if (!showReplies) return line;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 6 }}>
      {line}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("View replies")}
        onPress={onOpenReplyChain}
        hitSlop={6}
        style={{ padding: 4 }}
      >
        <NativeSymbol
          ios="bubble.left.and.bubble.right"
          android="chatbubbles-outline"
          color={tokens.mutedForeground}
          size={16}
        />
      </Pressable>
    </View>
  );
}
