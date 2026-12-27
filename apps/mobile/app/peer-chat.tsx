import { peerConversations } from "@rakazo/core";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Text, View } from "react-native";
import { NativeActionButton } from "../components/native-action-button";
import { PeerPrivacyLabel } from "../components/peer-privacy-label";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import type { MobileBot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { Cursor, History } from "../lib/peer-history";
import { exchangeHistory, history, updateHistory } from "../lib/peer-history";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";

type PeerRoute = { botId: string; peerBotId: string; groupId?: string; messageId?: string };

export default function PeerChat() {
  const { botId, peerBotId, groupId, messageId } = useLocalSearchParams<PeerRoute>();
  const [dismissed, setDismissed] = useState<string>();
  const focus = !groupId && messageId !== dismissed ? messageId : undefined;
  return (
    <PeerViewer
      key={JSON.stringify([botId, peerBotId, groupId, focus])}
      messageId={focus}
      onLatest={() => setDismissed(focus)}
      botId={botId}
      peerBotId={peerBotId}
      groupId={groupId}
    />
  );
}

function PeerViewer({
  botId,
  peerBotId,
  groupId,
  messageId,
  onLatest,
}: PeerRoute & { onLatest: () => void }) {
  const loaded = useRef<History | undefined>(undefined);
  const following = useRef(!messageId);
  const { t } = useI18n();
  const router = useRouter();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const cursors: Cursor[] = [{ target: { botId } }];
        if (groupId) cursors.push({ target: { groupId } });
        const [bots, result] = await Promise.all([
          call<MobileBot[]>("bots/list"),
          messageId
            ? exchangeHistory(call, botId, peerBotId, messageId)
            : history(call, botId, peerBotId, cursors, loaded.current).then((latest) => ({
                latest,
                jump: false,
              })),
        ]);
        return {
          ...result,
          source: bots.find((b) => b.id === botId),
          peer: bots.find((b) => b.id === peerBotId),
        };
      },
      [botId, peerBotId, groupId, messageId],
    ),
    workRefreshDelay,
  );
  const { latest, source, peer, jump } = state.data ?? {};
  const [merged, setCurrent] = useState<History>();
  const current = merged ?? latest;
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    loaded.current = latest;
    setCurrent((previous) => (previous && latest ? updateHistory(previous, latest) : latest));
  }, [latest]);
  const conversation = peerConversations(current?.rows ?? [], botId).find(
    (p) => p.peerBotId === peerBotId,
  );
  async function earlier() {
    if (busy || !latest || !current?.cursors.length) return;
    setBusy(true);
    try {
      const page = await history(await state.request(), botId, peerBotId, current.cursors);
      // Prepending older messages is a reading action. Resume when scrolled to the end.
      if (page.rows.length) following.current = false;
      setCurrent((previous) => previous && updateHistory(previous, page));
    } catch {
      Alert.alert(t("Something went wrong. Try again."));
    } finally {
      setBusy(false);
    }
  }
  const name = peer?.name ?? conversation?.peerBotName ?? t("Bot");
  return (
    // Skip the participant card and paging control when anchoring the first visible message.
    <WorkScreen state={state} followOutput={messageId ? false : following} anchorFrom={2}>
      <SettingsGroup>
        <SettingsRow title={[source?.name ?? t("Bot"), name].join(" ↔ ")} detail={t("Read only")} />
        {peer ? (
          <SettingsRow
            accessibilityRole="button"
            title={t("Open chat")}
            value={name}
            chevron="right"
            onPress={() => router.push({ pathname: "/thread", params: { botId: peer.id, name } })}
          />
        ) : null}
      </SettingsGroup>
      {current?.cursors.length ? (
        <NativeActionButton
          label={t("Load earlier messages")}
          busy={busy}
          prominence="plain"
          onPress={() => void earlier()}
        />
      ) : null}
      {!conversation ? (
        <Text style={{ color: native.secondaryLabel }}>
          {messageId ? t("Original message unavailable") : t("No messages")}
        </Text>
      ) : (
        conversation.messages.map((m) => (
          <View
            key={m.id}
            style={{
              alignSelf: m.direction === "sent" ? "flex-end" : "flex-start",
              maxWidth: "90%",
              gap: 5,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                columnGap: 6,
                rowGap: 2,
              }}
            >
              {m.confidential ? <PeerPrivacyLabel color={native.secondaryLabel} /> : null}
              <Text style={{ color: native.secondaryLabel, fontSize: 13 }}>
                {m.direction === "sent" ? (source?.name ?? t("Bot")) : name} ·{" "}
                {new Date(m.createdAt).toLocaleString()}
              </Text>
            </View>
            <View
              style={{
                borderRadius: 16,
                padding: 14,
                backgroundColor: native.groupedCell,
                ...(m.messageId === messageId && { borderWidth: 1, borderColor: native.label }),
              }}
            >
              <Text selectable style={{ color: native.label, fontSize: 16, lineHeight: 23 }}>
                {m.text}
              </Text>
            </View>
          </View>
        ))
      )}
      {jump ? (
        <NativeActionButton label={t("Jump to latest")} prominence="plain" onPress={onLatest} />
      ) : null}
    </WorkScreen>
  );
}
