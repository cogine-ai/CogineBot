import { useRouter } from "expo-router";
import { Text, View } from "react-native";
import { BotAvatar } from "../components/bot-avatar";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import { subscribeWorkbench } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { useWorkResource } from "../lib/use-work-resource";
import { exchangeTarget, readWorkbench } from "../lib/workbench";

export default function CollaborationToday() {
  const router = useRouter();
  const { t } = useI18n();
  const state = useWorkResource(readWorkbench, { subscribe: subscribeWorkbench });
  const { bots, today = [] } = state.data ?? {};
  const labels = {
    question: t("Question"),
    request: t("Request"),
    status: t("Progress"),
    result: t("Reply"),
    fyi: t("Message"),
    dispatch: t("Assigned"),
    handoff: t("Transferred"),
    stopped: t("Stopped"),
  };
  return (
    <WorkScreen state={state}>
      {today.length ? (
        <SettingsGroup>
          {today.map((event) => {
            const from = bots?.get(event.from);
            const to = bots?.get(event.to);
            return (
              <SettingsRow
                key={event.id}
                accessibilityRole="button"
                leading={
                  from && to ? (
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <BotAvatar identity={from.id} color={from.color} size={25} />
                      <View style={{ marginStart: -6, marginTop: 14 }}>
                        <BotAvatar identity={to.id} color={to.color} size={25} />
                      </View>
                    </View>
                  ) : null
                }
                title={[from?.name ?? t("Bot"), to?.name ?? t("Bot")].join(" → ")}
                detail={[labels[event.kind], event.text].filter(Boolean).join(" · ")}
                numberOfLines={3}
                value={event.time}
                chevron="right"
                onPress={() => router.push(exchangeTarget(event))}
              />
            );
          })}
        </SettingsGroup>
      ) : (
        <Text style={{ color: native.secondaryLabel, textAlign: "center" }}>
          {t("No collaboration today")}
        </Text>
      )}
    </WorkScreen>
  );
}
