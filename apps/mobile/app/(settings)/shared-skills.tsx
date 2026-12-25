import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import { AgentSkillCatalogEntrySchema } from "@rakazo/contracts";
import { Stack, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, ScrollView, Text } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import { NativeActionButton } from "../../components/native-action-button";
import { SettingsGroup, SettingsRow } from "../../components/settings-group";
import { SharedSkillEditor } from "../../components/shared-skill-editor";
import { useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";
import { useSpaceSettings, useSpaceSettingsKey } from "../../lib/space-settings";

const catalog = AgentSkillCatalogEntrySchema.array();

export default function SharedSkills() {
  const { spaceId } = useLocalSearchParams<{ spaceId?: string }>();
  const target = typeof spaceId === "string" ? spaceId : undefined;
  const key = useSpaceSettingsKey(target);
  const focused = useIsFocused();
  const { t } = useI18n();
  if (!target)
    return (
      <Text style={{ color: native.secondaryLabel, padding: 20 }}>
        {t("This page isn't available")}
      </Text>
    );
  return focused ? <SkillCatalog key={key} spaceId={target} /> : null;
}

function SkillCatalog({ spaceId }: { spaceId: string }) {
  const { t } = useI18n();
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const search = useRef<SearchBarCommands>(null);
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<AgentSkillCatalogEntry[] | null>();
  const [editor, setEditor] = useState<AgentSkillCatalogEntry | "new">();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void rpc("agentSkills/list")
      .then((value) => {
        if (active && isCurrent()) setEntries(catalog.parse(value));
      })
      .catch(() => {
        if (active && isCurrent()) setEntries(null);
      });
    return () => {
      active = false;
    };
  }, [attempt, rpc, isCurrent]);

  function reload() {
    setEntries(undefined);
    setAttempt((value) => value + 1);
  }
  function create() {
    if (isCurrent() && entries) setEditor("new");
  }
  function close(refresh: boolean) {
    if (!isCurrent()) return;
    setEditor(undefined);
    if (refresh) {
      if (Platform.OS === "ios") search.current?.cancelSearch();
      else search.current?.clearText();
      setQuery("");
      reload();
    }
  }
  const filter = query.trim().toLowerCase();
  const visible = entries?.filter(
    ({ name, description }) =>
      name.toLowerCase().includes(filter) || description.toLowerCase().includes(filter),
  );
  const sections = [
    { source: "user", label: t("My skills") },
    { source: "plugin", label: t("Plugin") },
    { source: "builtin", label: t("Built-in") },
  ];
  return (
    <>
      <Stack.Screen
        options={{
          headerSearchBarOptions: {
            ref: search,
            placeholder: t("Search shared skills"),
            hideWhenScrolling: false,
            autoCapitalize: "none",
            onChangeText: (event) => setQuery(event.nativeEvent.text),
            onClose: () => setQuery(""),
            onCancelButtonPress: () => setQuery(""),
          },
          ...(Platform.OS === "ios"
            ? {
                unstable_headerRightItems: () => [
                  {
                    type: "button" as const,
                    label: t("New skill"),
                    icon: { type: "sfSymbol" as const, name: "plus" as const },
                    disabled: !entries,
                    onPress: create,
                  },
                ],
              }
            : {
                headerRight: () => (
                  <NativeActionButton
                    accessibilityLabel={t("New skill")}
                    icon={{ ios: "plus", android: "add", size: 24 }}
                    prominence="plain"
                    disabled={!entries}
                    onPress={create}
                  />
                ),
              }),
        }}
      />
      <ScrollView
        style={{ flex: 1, backgroundColor: native.groupedPage }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: 40 }}
      >
        {entries === undefined ? (
          <ActivityIndicator color={native.secondaryLabel} />
        ) : entries === null ? (
          <SettingsGroup label={t("Could not load skills.")}>
            <SettingsRow title={t("Retry")} accessibilityRole="button" onPress={reload} />
          </SettingsGroup>
        ) : !visible?.length ? (
          <Text style={{ textAlign: "center", color: native.secondaryLabel, padding: 24 }}>
            {filter ? t("No results") : t("No skills yet")}
          </Text>
        ) : (
          sections.map(({ source, label }) => {
            const group = visible.filter((entry) => entry.source === source);
            if (!group.length) return null;
            return (
              <SettingsGroup key={source} label={label}>
                {group.map((entry) => (
                  <SettingsRow
                    key={entry.id}
                    title={entry.name}
                    detail={entry.description}
                    numberOfLines={2}
                    chevron="right"
                    accessibilityRole="button"
                    onPress={() => {
                      if (isCurrent()) setEditor(entry);
                    }}
                  />
                ))}
              </SettingsGroup>
            );
          })
        )}
      </ScrollView>
      {editor ? <SharedSkillEditor spaceId={spaceId} entry={editor} close={close} /> : null}
    </>
  );
}
