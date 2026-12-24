import type { BotHoldingSummary } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { useCallback } from "react";
import { Pressable, Text } from "react-native";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";
import { NativeSymbol } from "./native-symbol";
import { Chevron } from "./row-accessories";

export function WorkProgress({ botId }: { botId: string }) {
  const router = useRouter();
  const { t } = useI18n();
  const { data, valid } = useWorkResource(
    useCallback(
      async (call: WorkRequest) =>
        (await call<BotHoldingSummary[]>("bots/holdingSummary")).find((s) => s.botId === botId) ??
        null,
      [botId],
    ),
    workRefreshDelay,
  );
  if (!valid) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("On hand")}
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
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, color: native.label }}>
        {data?.ownerAttentionTitle || data?.attentionTitle || t("On hand")}
      </Text>
      {data ? <Text style={{ color: native.secondaryLabel }}>{data.openCount}</Text> : null}
      <Chevron />
    </Pressable>
  );
}
