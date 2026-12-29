import type { RoutineOfferDraft } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Text, View } from "react-native";
import { rpc } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../../lib/mobile-scope";
import { useMobileTokens } from "../../lib/native";
import { NativeActionButton } from "../native-action-button";
import { NativeSymbol } from "../native-symbol";

export function RoutineOfferCard({
  botId,
  spaceId,
  messageId,
  offer,
}: {
  botId: string;
  spaceId: string;
  messageId: string;
  offer: RoutineOfferDraft;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const router = useRouter();
  const [owner] = useState(captureMobileScope);
  const [status, setStatus] = useState<"idle" | "busy" | "dismissed" | "error">("idle");
  if (status === "dismissed" || !isMobileScopeCurrent(owner)) return null;
  const frequency =
    offer.frequency === "weekly"
      ? t("Every Monday")
      : offer.frequency === "weekdays"
        ? t("Weekdays")
        : t("Every day");
  async function dismiss() {
    if (!isMobileScopeCurrent(owner)) return;
    setStatus("busy");
    try {
      await rpc("routines/dismissOffer", { botId, messageId });
      if (isMobileScopeCurrent(owner)) setStatus("dismissed");
    } catch {
      if (isMobileScopeCurrent(owner)) setStatus("error");
    }
  }
  return (
    <View
      style={{
        padding: 14,
        borderRadius: 18,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.card,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <NativeSymbol
          ios="calendar.badge.clock"
          android="calendar-outline"
          size={20}
          color={tokens.mutedForeground}
        />
        <View style={{ flex: 1, gap: 3 }}>
          <Text
            numberOfLines={2}
            style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}
          >
            {offer.name}
          </Text>
          <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
            {frequency} {offer.time}
          </Text>
        </View>
        <NativeActionButton
          busy={status === "busy"}
          prominence="quiet"
          accessibilityLabel={t("Dismiss")}
          icon={{ ios: "xmark", android: "close", size: 16, color: tokens.mutedForeground }}
          onPress={dismiss}
        />
      </View>
      <NativeActionButton
        disabled={status === "busy"}
        label={t("Set up routine")}
        prominence="secondary"
        onPress={() => {
          if (isMobileScopeCurrent(owner))
            router.push({
              pathname: "/routine-edit",
              params: { spaceId, botId, offerMessageId: messageId },
            });
        }}
      />
      {status === "error" ? (
        <Text style={{ color: tokens.destructive }}>{t("Something went wrong. Try again.")}</Text>
      ) : null}
    </View>
  );
}
