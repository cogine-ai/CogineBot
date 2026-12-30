import { useRouter } from "expo-router";
import { Alert, Text, View } from "react-native";
import { BotAvatar } from "../components/bot-avatar";
import { NativeActionButton } from "../components/native-action-button";
import { NativeSymbol } from "../components/native-symbol";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import { subscribeWorkbench } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { native, useMobileTokens } from "../lib/native";
import { useWorkResource } from "../lib/use-work-resource";
import { readWorkbench } from "../lib/workbench";

export default function Workbench() {
  const router = useRouter();
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const state = useWorkResource(readWorkbench, { subscribe: subscribeWorkbench });
  const { pending = [], today = [], bots, open = [], paused = [] } = state.data ?? {};
  const avatar = (id: string) => {
    const bot = bots?.get(id);
    return bot ? <BotAvatar color={bot.color} identity={bot.id} size={32} /> : null;
  };
  const labels = {
    login: t("Website login"),
    approval: t("Approval required"),
    secret: t("Secure input"),
  };
  return (
    <WorkScreen state={state}>
      <SettingsGroup label={t("Waiting for you")}>
        {pending.length ? (
          pending.map((q) => (
            <View key={q.id} style={{ flexDirection: "row", alignItems: "center" }}>
              <View style={{ flex: 1 }}>
                <SettingsRow
                  accessibilityRole="button"
                  numberOfLines={3}
                  leading={avatar(q.botId)}
                  title={q.action ? labels[q.action] : q.preview || t("Open chat")}
                  detail={[
                    bots?.get(q.botId)?.name,
                    q.paused && t("Paused"),
                    q.target.pathname === "/thread" && t("Open chat"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  chevron="right"
                  onPress={() => router.push(q.target)}
                />
              </View>
              {q.stopTarget && (
                <NativeActionButton
                  label={t("Stop")}
                  prominence="quiet"
                  size="compact"
                  style={{ marginEnd: 12 }}
                  disabled={state.busy}
                  onPress={() =>
                    Alert.alert(t("Stop this run?"), q.preview, [
                      { text: t("Cancel"), style: "cancel" },
                      {
                        text: t("Stop"),
                        style: "destructive",
                        onPress: () =>
                          void state.mutate(
                            (call) => call("threads/stopQuestion", q.stopTarget),
                            undefined,
                            t("Failed to stop work"),
                          ),
                      },
                    ])
                  }
                />
              )}
            </View>
          ))
        ) : (
          <SettingsRow
            title={t("All caught up")}
            leading={
              <NativeSymbol
                ios="checkmark.circle"
                android="checkmark-circle-outline"
                color={tokens.success}
                size={22}
              />
            }
          />
        )}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          accessibilityRole="button"
          accessibilityLabel={`${t("Today’s collaboration")} · ${today.length}`}
          title={t("Today’s collaboration")}
          value={String(today.length)}
          chevron="right"
          leading={
            <NativeSymbol
              ios="bubble.left.and.bubble.right"
              android="chatbubbles-outline"
              size={22}
            />
          }
          onPress={() => router.push("/collaboration-today")}
        />
      </SettingsGroup>
      {(
        [
          [t("In progress"), open],
          [t("Paused"), paused],
        ] as const
      ).map(([label, tasks]) => (
        <SettingsGroup key={label} label={label}>
          {tasks.map(({ id, botId, title, stageNote, notes }) => (
            <SettingsRow
              key={id}
              accessibilityRole="button"
              numberOfLines={3}
              leading={avatar(botId)}
              title={title}
              detail={[bots?.get(botId)?.name, stageNote || notes].filter(Boolean).join(" · ")}
              chevron="right"
              onPress={() => router.push({ pathname: "/holding", params: { botId, itemId: id } })}
            />
          ))}
        </SettingsGroup>
      ))}
      {!open.length && !paused.length && !pending.length && !today.length ? (
        <Text style={{ color: native.secondaryLabel, textAlign: "center" }}>{t("No tasks")}</Text>
      ) : null}
    </WorkScreen>
  );
}
