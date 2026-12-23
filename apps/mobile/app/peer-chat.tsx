import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { mergePeerHistory, peerConversations } from "@rakazo/core";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Text, View } from "react-native";
import { NativeActionButton } from "../components/native-action-button";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import type { MobileBot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource } from "../lib/use-work-resource";

type Cursor = { target: { botId: string } | { groupId: string }; before?: number };
type History = { rows: ThreadMessage[]; cursors: Cursor[] };

// The originating group holds the sent receipt. Replies can live in the direct thread.
// Bound sparse history scans so a long-running bot never blocks opening the viewer.
async function history(
  call: WorkRequest,
  botId: string,
  peerBotId: string,
  initial: Cursor[],
): Promise<History> {
  let cursors = initial;
  let rows: ThreadMessage[] = [];
  for (let i = 0; i < 5 && cursors.length; i++) {
    const pages = await Promise.all(
      cursors.map(async ({ target, before }) => {
        const page = await call<ThreadMessagePage>("threads/messages", {
          ...target,
          before,
          includePeerRuns: true,
        });
        if (before !== undefined && page.olderCursor !== null && page.olderCursor >= before)
          throw new Error("Invalid history cursor");
        const receipts = page.messages.filter(
          (m) =>
            (!m.botId || m.botId === botId) &&
            m.blocks.some(
              (b) =>
                (b.kind === "bot_message_sent" && b.toBotId === peerBotId) ||
                (b.kind === "bot_message_received" && b.fromBotId === peerBotId),
            ),
        );
        return {
          receipts,
          next: page.olderCursor === null ? [] : [{ target, before: page.olderCursor }],
        };
      }),
    );
    rows = mergePeerHistory(
      rows,
      pages.flatMap((p) => p.receipts),
    );
    cursors = pages.flatMap((p) => p.next);
    if (rows.length) break;
  }
  return { rows, cursors };
}
export default function PeerChat() {
  const { botId, peerBotId, groupId } = useLocalSearchParams<{
    botId: string;
    peerBotId: string;
    groupId?: string;
  }>();
  const { t } = useI18n();
  const router = useRouter();
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const cursors: Cursor[] = [{ target: { botId } }];
        if (groupId) cursors.push({ target: { groupId } });
        const [bots, latest] = await Promise.all([
          call<MobileBot[]>("bots/list"),
          history(call, botId, peerBotId, cursors),
        ]);
        return {
          latest,
          source: bots.find((b) => b.id === botId),
          peer: bots.find((b) => b.id === peerBotId),
        };
      },
      [botId, peerBotId, groupId],
    ),
  );
  const { latest, source, peer } = state.data ?? {};
  const [older, setOlder] = useState<{ base: History; history: History }>();
  const [busy, setBusy] = useState(false);
  const current = older && older.base === latest ? older.history : latest;
  const conversation = peerConversations(current?.rows ?? [], botId).find(
    (p) => p.peerBotId === peerBotId,
  );
  async function earlier() {
    if (busy || !latest || !current?.cursors.length) return;
    setBusy(true);
    try {
      const page = await history(await state.request(), botId, peerBotId, current.cursors);
      setOlder({
        base: latest,
        history: { rows: mergePeerHistory(page.rows, current.rows), cursors: page.cursors },
      });
    } catch {
      Alert.alert(t("Something went wrong. Try again."));
    } finally {
      setBusy(false);
    }
  }
  const name = peer?.name ?? conversation?.peerBotName ?? t("Bot");
  return (
    <WorkScreen state={state}>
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
        <Text style={{ color: native.secondaryLabel }}>{t("No messages")}</Text>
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
            <Text style={{ color: native.secondaryLabel, fontSize: 13 }}>
              {m.direction === "sent" ? (source?.name ?? t("Bot")) : name} ·{" "}
              {new Date(m.createdAt).toLocaleString()}
            </Text>
            <View style={{ borderRadius: 16, padding: 14, backgroundColor: native.groupedCell }}>
              <Text selectable style={{ color: native.label, fontSize: 16, lineHeight: 23 }}>
                {m.text}
              </Text>
            </View>
          </View>
        ))
      )}
    </WorkScreen>
  );
}
