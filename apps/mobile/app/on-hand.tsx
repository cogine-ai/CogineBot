import type { BotT3Session, HoldingListItem } from "@rakazo/contracts";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { Text } from "react-native";
import { NativeDisclosure } from "../components/native-disclosure";
import { SessionRows } from "../components/session-rows";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { WorkScreen } from "../components/work-screen";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import type { WorkRequest } from "../lib/use-work-resource";
import { useWorkResource, workRefreshDelay } from "../lib/use-work-resource";
import { progressDetail } from "../lib/work-progress";

function group(item: HoldingListItem) {
  if (item.status === "done") return "done";
  if (item.kind === "standing") return "standing";
  if (item.status === "parked") return "paused";
  return item.attentionAt || item.waitKinds.includes("owner") ? "attention" : "open";
}

export default function OnHand() {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  const router = useRouter();
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const state = useWorkResource(
    useCallback(
      async (call: WorkRequest) => {
        const [items, sessions] = await Promise.all([
          call<HoldingListItem[]>("holdings/list", { botId }),
          call<BotT3Session[]>("holdings/unattachedSessions", { botId }),
        ]);
        const all = new Map(sessions.map((s) => [s.id, s]));
        for (const item of items) if (item.t3Session) all.set(item.t3Session.id, item.t3Session);
        return { items, sessions: [...all.values()] };
      },
      [botId],
    ),
    workRefreshDelay,
  );
  const labels = {
    attention: t("Needs you"),
    open: t("In progress"),
    paused: t("Paused"),
    standing: t("Standing duties"),
    done: t("Completed"),
  };
  return (
    <WorkScreen state={state}>
      {Object.entries(labels).map(([key, label]) => {
        const items = state.data?.items.filter((item) => group(item) === key);
        if (!items?.length) return null;
        const rows = items.map((item) => (
          <SettingsRow
            accessibilityRole="button"
            key={item.id}
            title={item.title}
            detail={
              item.handoffRecipient?.name ??
              progressDetail(item) ??
              item.stageNote ??
              item.wakeNote ??
              undefined
            }
            value={item.kind === "standing" && item.status === "parked" ? t("Paused") : undefined}
            chevron="right"
            onPress={() =>
              router.push({ pathname: "/holding", params: { botId, itemId: item.id } })
            }
          />
        ));
        return key === "attention" || key === "open" ? (
          <SettingsGroup key={key} label={label}>
            {rows}
          </SettingsGroup>
        ) : (
          <NativeDisclosure
            key={key}
            label={`${label} · ${items.length}`}
            expanded={!!expanded[key]}
            onExpandedChange={(open) => setExpanded((prev) => ({ ...prev, [key]: open }))}
          >
            <SettingsGroup>{rows}</SettingsGroup>
          </NativeDisclosure>
        );
      })}
      <SessionRows sessions={state.data?.sessions ?? []} />
      {!state.data?.items.length && !state.data?.sessions.length ? (
        <Text style={{ color: native.secondaryLabel }}>{t("No tasks")}</Text>
      ) : null}
    </WorkScreen>
  );
}
