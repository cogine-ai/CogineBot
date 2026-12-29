import { MenuView } from "@expo/ui/community/menu";
import type { MessagingInstallations } from "@rakazo/contracts";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Text, View } from "react-native";
import { MenuPicker } from "../../components/menu-picker";
import { NativeSymbol } from "../../components/native-symbol";
import { SettingsGroup, SettingsRow } from "../../components/settings-group";
import type { MobileBot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { native, useResolvedAppearance } from "../../lib/native";
import { useSpaceSettingsKey } from "../../lib/space-settings";
import { useSlackWorkspaces } from "../../lib/use-slack-workspaces";

export default function SlackWorkspaces() {
  const { spaceId, installationId } = useLocalSearchParams<{
    spaceId?: string;
    installationId?: string;
  }>();
  const target = typeof spaceId === "string" ? spaceId : undefined;
  const key = useSpaceSettingsKey(target);
  const [origin] = useState(key);
  const focused = useIsFocused();
  const { t } = useI18n();
  if (!target || key !== origin)
    return (
      <Text style={{ color: native.secondaryLabel, padding: 20 }}>
        {t("This page isn't available")}
      </Text>
    );
  return focused ? <Workspaces spaceId={target} installationId={installationId} /> : null;
}

function Workspaces({ spaceId, installationId }: { spaceId: string; installationId?: string }) {
  const { t } = useI18n();
  const state = useSlackWorkspaces(spaceId);
  const { page, busy, notice, reload } = state;
  const [botId, select] = useState("");
  const workspaces = page?.kind === "workspaces" ? page.list.workspaces : [];
  const match = workspaces.find((row) => row.id === installationId);
  const ordered = match ? [match, ...workspaces.filter((row) => row !== match)] : workspaces;
  const selected =
    page?.kind === "workspaces" ? page.bots.find((bot) => bot.id === botId) : undefined;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: native.groupedPage }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: 40 }}
      refreshControl={
        <RefreshControl
          refreshing={busy && !!page}
          enabled={!busy}
          onRefresh={busy ? undefined : reload}
        />
      }
    >
      {page === undefined ? (
        <ActivityIndicator color={native.secondaryLabel} />
      ) : page === null ? (
        <SettingsGroup label={t("Couldn't load messaging settings")}>
          <SettingsRow
            title={t("Retry")}
            accessibilityRole="button"
            disabled={busy}
            onPress={reload}
          />
        </SettingsGroup>
      ) : (
        <>
          {notice ? (
            <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
              {notice === "expired"
                ? t("Authorization timed out. Please try again.")
                : notice === "failed"
                  ? t("Slack authorization failed.")
                  : notice === "browser"
                    ? t("Could not open the link.")
                    : notice === "changed"
                      ? t("Settings changed elsewhere.")
                      : t("Update not confirmed. Check the current status.")}
            </Text>
          ) : null}
          {page.kind === "authorizing" ? (
            <SettingsGroup label={t("Waiting for Slack authorization")}>
              <SettingsRow title={page.attempt.botName} trailing={<ActivityIndicator />} />
              <SettingsRow
                title={t("Open in browser")}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => state.reopen(page.attempt)}
              />
              <SettingsRow
                title={t("Cancel")}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void state.cancel(page.attempt)}
              />
            </SettingsGroup>
          ) : (
            <>
              <SettingsGroup>
                {ordered.map((row) => (
                  <WorkspaceRow
                    key={row.id}
                    row={row}
                    enabled={page.list.available}
                    bot={page.bots.find((bot) => bot.id === row.botId)}
                    state={state}
                  />
                ))}
              </SettingsGroup>
              {page.list.available && page.bots.length ? (
                <SettingsGroup>
                  <MenuPicker
                    fullWidth
                    label={t("Connect Slack")}
                    value={selected?.id ?? ""}
                    displayValue={selected?.name ?? t("Choose a Bot")}
                    choices={page.bots.map((bot) => ({ key: bot.id, label: bot.name }))}
                    disabled={busy}
                    onChange={select}
                  />
                  {selected ? (
                    <SettingsRow
                      title={t("Open in browser")}
                      trailing={
                        <NativeSymbol
                          ios="arrow.up.right"
                          android="open-outline"
                          color={native.secondaryLabel}
                        />
                      }
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void state.start(selected)}
                    />
                  ) : null}
                </SettingsGroup>
              ) : !page.list.workspaces.length ? (
                <Text style={{ color: native.secondaryLabel, textAlign: "center" }}>
                  {page.list.available ? t("Bot unavailable") : t("Slack not enabled")}
                </Text>
              ) : null}
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

function WorkspaceRow({
  row,
  bot,
  enabled,
  state,
}: {
  row: MessagingInstallations["workspaces"][number];
  bot?: MobileBot;
  enabled: boolean;
  state: ReturnType<typeof useSlackWorkspaces>;
}) {
  const { t } = useI18n();
  const colorScheme = useResolvedAppearance();
  const available = enabled && bot && row.status !== "unavailable";
  const status = !enabled
    ? t("Unavailable")
    : !available
      ? t("Bot unavailable")
      : row.status === "active"
        ? t("Connected")
        : row.status === "paused"
          ? t("Paused")
          : t("Reconnect required");
  const detail = [
    bot?.name,
    row.installerName && t("Installed by {name}", { name: row.installerName }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsRow
      title={row.workspaceName}
      detail={detail}
      value={status}
      trailing={
        state.busy ? null : (
          <MenuView
            title={row.workspaceName}
            colorScheme={colorScheme}
            actions={[
              ...(available && (row.status === "active" || row.status === "paused")
                ? [
                    {
                      id: "pause",
                      title: row.status === "active" ? t("Pause") : t("Resume"),
                    },
                  ]
                : []),
              ...(available ? [{ id: "reconnect", title: t("Reconnect") }] : []),
              {
                id: "disconnect",
                title: t("Disconnect"),
                attributes: { destructive: true },
              },
            ]}
            onPressAction={({ nativeEvent: { event } }) => {
              if (event === "pause") void state.pause(row);
              if (event === "reconnect" && bot) void state.start(bot, row);
              if (event === "disconnect")
                Alert.alert(
                  t("Disconnect {name}?", { name: row.workspaceName }),
                  t(
                    "The bot will stop sending and receiving messages in this workspace. Conversation history will be kept.",
                  ),
                  [
                    { text: t("Cancel"), style: "cancel" },
                    {
                      text: t("Disconnect"),
                      style: "destructive",
                      onPress: () => void state.disconnect(row),
                    },
                  ],
                );
            }}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={`${t("Manage")}, ${row.workspaceName}`}
              accessible
              style={{
                width: 44,
                height: 44,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <NativeSymbol ios="ellipsis" android="ellipsis-horizontal" />
            </View>
          </MenuView>
        )
      }
    />
  );
}
