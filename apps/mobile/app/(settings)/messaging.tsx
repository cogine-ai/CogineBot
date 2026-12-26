import type { MessagingAgentConnection, MessagingChannelMembership } from "@rakazo/contracts";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import type { AlertButton } from "react-native";
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Text } from "react-native";
import { ConversationPolicy } from "../../components/conversation-policy";
import { MenuPicker } from "../../components/menu-picker";
import { SettingsGroup, SettingsRow } from "../../components/settings-group";
import { messagingProviderLabel } from "../../lib/api";
import { availableConnectionActions } from "../../lib/external-messaging";
import { useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";
import { useSpaceSettingsKey } from "../../lib/space-settings";
import { useExternalMessaging } from "../../lib/use-external-messaging";

export default function MessagingSettings() {
  const params = useLocalSearchParams<{ spaceId?: string; conversationId?: string }>();
  const target = typeof params.spaceId === "string" ? params.spaceId : undefined;
  const key = useSpaceSettingsKey(target);
  const [owner] = useState(key);
  const focused = useIsFocused();
  const { t } = useI18n();
  if (!target || key !== owner) {
    return (
      <Text style={{ padding: 20, color: native.secondaryLabel }}>
        {t("This page isn't available")}
      </Text>
    );
  }
  return focused ? (
    <Messaging
      key={params.conversationId ?? ""}
      spaceId={target}
      conversationId={params.conversationId}
    />
  ) : null;
}

function Messaging({ spaceId, conversationId }: { spaceId: string; conversationId?: string }) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const state = useExternalMessaging(spaceId);
  const { page, busy, refreshing, error, botId, link } = state;
  const disabled = busy || refreshing;
  const notice =
    error === "load"
      ? t("Couldn't load messaging settings")
      : error === "expired"
        ? t("Link code expired")
        : error === "poll"
          ? t("Could not check link status")
          : error === "save"
            ? t("Update not confirmed. Check the current status.")
            : null;
  if (conversationId && page) {
    const room = page.conversations.find((row) => row.id === conversationId);
    const bot = page.bots.find((row) => row.id === room?.botId);
    if (!room || !bot)
      return (
        <Text style={{ padding: 20, color: native.secondaryLabel }}>
          {t("This page isn't available")}
        </Text>
      );
    return (
      <>
        <Stack.Screen options={{ title: room.displayName || t("Team conversation") }} />
        <ConversationPolicy
          room={room}
          bot={bot}
          busy={busy}
          notice={notice}
          onSave={async (policy) => {
            if (await state.save(room, policy)) router.back();
          }}
        />
      </>
    );
  }
  function confirm(title: string, detail: string, actions: AlertButton[]) {
    Alert.alert(title, detail, [{ text: t("Cancel"), style: "cancel" }, ...actions]);
  }
  function channelActions(row: MessagingChannelMembership): AlertButton[] {
    if (row.status === "approved")
      return [
        {
          text: t("Leave channel"),
          style: "destructive",
          onPress: () => void state.membership(row, "leave"),
        },
      ];
    if (row.status !== "invited") return [];
    return [
      {
        text: t("Decline"),
        style: "destructive",
        onPress: () => void state.membership(row, "decline"),
      },
      { text: t("Accept"), onPress: () => void state.membership(row, "accept") },
    ];
  }
  function connectionActions(row: MessagingAgentConnection): AlertButton[] {
    return availableConnectionActions(row).map((action) => ({
      text:
        action === "revoke"
          ? t("Revoke connection")
          : action === "accept"
            ? t("Accept")
            : t("Decline"),
      style: action === "accept" ? "default" : "destructive",
      onPress: () => void state.connection(row, action),
    }));
  }
  const selected = page?.availableBots.find((bot) => bot.id === botId);
  const labels = {
    invited: t("Invited"),
    approved: t("Connected"),
    declined: t("Declined"),
    left: t("Left channel"),
    pending: t("Pending"),
    revoked: t("Revoked"),
  };
  const empty =
    page &&
    (!page.providers.length || !page.availableBots.length) &&
    !page.identities.length &&
    !page.conversations.length;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: native.groupedPage }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: 40 }}
      refreshControl={
        <RefreshControl refreshing={!!page && refreshing} onRefresh={() => void state.reload()} />
      }
    >
      {notice ? (
        <SettingsGroup>
          <SettingsRow
            title={t("Retry")}
            detail={notice}
            accessibilityRole="button"
            disabled={disabled}
            onPress={() => void state.reload()}
          />
        </SettingsGroup>
      ) : null}
      {!page && !error ? <ActivityIndicator /> : null}
      {empty ? (
        <Text style={{ color: native.secondaryLabel, textAlign: "center" }}>
          {page.providers.length ? t("Bot unavailable") : t("No messaging apps connected")}
        </Text>
      ) : null}
      {page ? (
        <>
          <SettingsGroup label={t("Linked chats")}>
            {page.identities.map((row) => {
              const provider = messagingProviderLabel(row.provider);
              const address =
                row.address.length > 10
                  ? `${row.address.slice(0, 3)}…${row.address.slice(-4)}`
                  : row.address;
              const detail = `${provider} · ${address}`;
              return (
                <SettingsRow
                  key={row.id}
                  title={row.botName}
                  detail={detail}
                  value={t("Unlink")}
                  disabled={disabled}
                  accessibilityRole="button"
                  onPress={() =>
                    confirm(t("Unlink {name}?", { name: row.botName }), detail, [
                      {
                        text: t("Unlink"),
                        style: "destructive",
                        onPress: () => void state.unlink(row),
                      },
                    ])
                  }
                />
              );
            })}
          </SettingsGroup>
          {page.providers.length > 0 && page.availableBots.length > 0 ? (
            <SettingsGroup
              label={t("Link a chat app")}
              footer={
                link
                  ? t("Send this code to the Bot in your chat app before {time}.", {
                      time: new Date(link.expires).toLocaleTimeString(locale, {
                        hour: "2-digit",
                        minute: "2-digit",
                      }),
                    })
                  : page.providers.map((provider) => messagingProviderLabel(provider)).join(" · ")
              }
            >
              <MenuPicker
                label={t("Bot")}
                fullWidth
                disabled={disabled}
                displayValue={selected?.name ?? t("Choose a Bot")}
                choices={page.availableBots.map((bot) => ({ key: bot.id, label: bot.name }))}
                value={botId}
                onChange={state.select}
              />
              {selected && !link ? (
                <SettingsRow
                  title={t("Get link code")}
                  accessibilityRole="button"
                  disabled={disabled}
                  onPress={() => void state.start()}
                />
              ) : null}
              {link && link.botId === selected?.id && link.expires > Date.now() ? (
                <Text
                  selectable
                  style={{
                    padding: 16,
                    color: native.label,
                    fontSize: 22,
                    fontWeight: "600",
                    textAlign: "center",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {link.code}
                </Text>
              ) : null}
            </SettingsGroup>
          ) : null}
          <SettingsGroup label={t("Channels")}>
            {page.channels.map((row) => {
              const title = row.name || messagingProviderLabel(row.provider);
              const bot = page.identities.find((owner) => owner.id === row.identityId)?.botName;
              const detail = [
                bot,
                messagingProviderLabel(row.provider),
                t("{count} members", { count: row.memberCount }),
              ]
                .filter(Boolean)
                .join(" · ");
              const actions = channelActions(row);
              return (
                <SettingsRow
                  key={row.id}
                  title={title}
                  detail={detail}
                  value={labels[row.status]}
                  disabled={disabled}
                  accessibilityRole={actions.length ? "button" : undefined}
                  chevron={actions.length ? "down" : undefined}
                  onPress={actions.length ? () => confirm(title, detail, actions) : undefined}
                />
              );
            })}
          </SettingsGroup>
          <SettingsGroup label={t("Bot connections")}>
            {page.connections.map((row) => {
              const bot = page.identities.find((item) => item.botId === row.botId);
              const title =
                !row.incoming && row.status !== "approved"
                  ? t("Outgoing request")
                  : row.peerBotName;
              const detail = [
                bot?.botName,
                (row.incoming || row.status === "approved") && row.peerOwnerLabel !== "owner"
                  ? row.peerOwnerLabel
                  : null,
              ]
                .filter(Boolean)
                .join(" · ");
              const actions = connectionActions(row);
              return (
                <SettingsRow
                  key={row.id}
                  title={title}
                  detail={detail}
                  value={labels[row.status]}
                  disabled={disabled}
                  accessibilityRole={actions.length ? "button" : undefined}
                  chevron={actions.length ? "down" : undefined}
                  onPress={actions.length ? () => confirm(title, detail, actions) : undefined}
                />
              );
            })}
          </SettingsGroup>
          <SettingsGroup label={t("Team conversations")}>
            {page.conversations.map((room) => (
              <SettingsRow
                key={room.id}
                title={room.displayName || t("Team conversation")}
                detail={[
                  messagingProviderLabel(room.provider),
                  page.bots.find((bot) => bot.id === room.botId)?.name,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                accessibilityRole="button"
                chevron="right"
                disabled={disabled}
                onPress={() =>
                  router.push({
                    pathname: "/messaging",
                    params: { spaceId, conversationId: room.id },
                  })
                }
              />
            ))}
          </SettingsGroup>
        </>
      ) : null}
    </ScrollView>
  );
}
