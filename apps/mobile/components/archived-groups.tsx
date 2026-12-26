import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import type { MobileGroup } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { useSpaceSettings } from "../lib/space-settings";
import { errorText } from "../lib/user-error";
import { GroupAvatar } from "./group-avatar";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

export function ArchivedGroups({ spaceId }: { spaceId: string }) {
  const focused = useIsFocused();
  return focused ? <GroupList key={spaceId} spaceId={spaceId} /> : null;
}

function GroupList({ spaceId }: { spaceId: string }) {
  const { t } = useI18n();
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [expanded, setExpanded] = useState(false);
  const [groups, setGroups] = useState<MobileGroup[] | null>([]);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const list = useCallback(async () => {
    const rows = await rpc<MobileGroup[]>("groups/listArchived");
    return rows.filter((group) => group.spaceId === spaceId && group.archivedAt);
  }, [rpc, spaceId]);
  useEffect(() => {
    let active = true;
    void list()
      .then((rows) => {
        if (active && isCurrent()) setGroups(rows);
      })
      .catch(() => {
        if (active && isCurrent()) setGroups(null);
      });
    return () => {
      active = false;
    };
  }, [attempt, list, isCurrent]);

  async function change(group: MobileGroup, action: "restore" | "remove") {
    if (busy.current || !isCurrent()) return;
    busy.current = true;
    setPending(true);
    try {
      // Refresh the list for stale dialogs. The server checks again under the group lock.
      const latest = await list();
      if (!isCurrent()) return;
      setGroups(latest);
      if (!latest.some((row) => row.id === group.id && row.archivedAt === group.archivedAt)) return;
      const result =
        action === "remove"
          ? await rpc<{ ok: boolean }>("groups/removeArchived", {
              groupId: group.id,
              expectedArchivedAt: group.archivedAt,
            })
          : await rpc<{ ok: boolean }>("groups/restore", { groupId: group.id });
      if (!result?.ok) throw new Error(t("Could not update chat"));
      if (isCurrent()) setGroups(latest.filter((row) => row.id !== group.id));
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof Error && "status" in err && err.status === 409) {
        setAttempt((n) => n + 1);
      }
      Alert.alert(t("Could not update chat"), errorText(err, t("Try again.")));
    } finally {
      busy.current = false;
      if (isCurrent()) setPending(false);
    }
  }

  function confirmDelete(group: MobileGroup) {
    if (busy.current || !isCurrent()) return;
    Alert.alert(group.name, t("Delete this group? Bots and their solo threads are kept."), [
      { text: t("Cancel"), style: "cancel" },
      { text: t("Delete"), style: "destructive", onPress: () => void change(group, "remove") },
    ]);
  }
  if (groups === null)
    return (
      <SettingsGroup label={t("Archived groups")}>
        <SettingsRow
          title={t("Retry")}
          accessibilityRole="button"
          onPress={() => {
            setGroups([]);
            setAttempt((n) => n + 1);
          }}
        />
      </SettingsGroup>
    );
  if (!groups.length) return null;
  return (
    <SettingsGroup>
      <SettingsRow
        title={t("Archived groups")}
        value={String(groups.length)}
        chevron={expanded ? "down" : "right"}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
      />
      {expanded
        ? groups.map((group) => (
            <SettingsRow
              key={group.id}
              title={group.name}
              leading={<GroupAvatar members={group.members} size={32} />}
              trailing={
                <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                  <NativeActionButton
                    label={t("Restore")}
                    accessibilityLabel={`${t("Restore")} ${group.name}`}
                    prominence="secondary"
                    disabled={pending}
                    onPress={() => void change(group, "restore")}
                  />
                  <NativeActionButton
                    accessibilityLabel={`${t("Delete group")} ${group.name}`}
                    icon={{ ios: "trash", android: "trash-outline", size: 19 }}
                    prominence="plain"
                    disabled={pending}
                    onPress={() => confirmDelete(group)}
                  />
                </View>
              }
            />
          ))
        : null}
    </SettingsGroup>
  );
}
