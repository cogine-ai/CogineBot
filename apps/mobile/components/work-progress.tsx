import { useRouter } from "expo-router";
import { memo, useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";
import type { ThreadPeerReplies } from "../lib/work-progress";
import { chatProgress, readChatWork } from "../lib/work-progress";
import { NativeSymbol } from "./native-symbol";
import { Chevron } from "./row-accessories";

export const WorkProgress = memo(function WorkProgress({
  botId,
  peers,
}: {
  botId: string;
  peers?: ThreadPeerReplies;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const needsRunLookup = peers?.needsRunLookup ?? false;
  const { data, valid, stale } = useWorkResource(
    useCallback(
      (call: WorkRequest) => readChatWork(call, botId, needsRunLookup),
      [botId, needsRunLookup],
    ),
    workRefreshDelay,
  );
  if (!valid) return null;
  const progress =
    data && !stale ? chatProgress(botId, data.items, peers, data.activity) : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[t("On hand"), progress?.count, progress?.title, progress?.detail]
        .filter(Boolean)
        .join(", ")}
      onPress={() => router.push({ pathname: "/on-hand", params: { botId } })}
      style={({ pressed }) => ({
        flexDirection: "row",
        gap: 8,
        paddingHorizontal: 12,
        alignItems: "center",
        minHeight: 44,
        marginVertical: 4,
        borderRadius: 14,
        backgroundColor: pressed ? native.fillPressed : native.fill,
      })}
    >
      <NativeSymbol ios="checklist" android="list" size={17} />
      <View style={{ flex: 1, paddingVertical: 7, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontSize: 14, color: native.label }}>
          {progress?.title || t("On hand")}
        </Text>
        {progress?.detail ? (
          <Text numberOfLines={1} style={{ fontSize: 13, color: native.secondaryLabel }}>
            {progress.detail}
          </Text>
        ) : null}
      </View>
      {progress?.count ? (
        <Text style={{ color: native.secondaryLabel, fontVariant: ["tabular-nums"] }}>
          {progress.count}
        </Text>
      ) : null}
      <Chevron />
    </Pressable>
  );
});
