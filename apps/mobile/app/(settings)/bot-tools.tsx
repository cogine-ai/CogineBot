import type { Bot, BuiltinToolName } from "@rakazo/contracts";
import { BUILTIN_TOOL_NAMES, disabledBuiltinToolSet } from "@rakazo/contracts";
import { Stack, useIsFocused, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, StyleSheet, Text, View } from "react-native";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../../components/settings-group";
import { trailingHeaderOptions } from "../../components/sheet-header";
import { useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";
import { closeSettingsSheet } from "../../lib/settings-sheet";
import { useSpaceSettings, useSpaceSettingsKey } from "../../lib/space-settings";

export default function BotTools() {
  const { spaceId, botId } = useLocalSearchParams<{ spaceId?: string; botId?: string }>();
  const target = typeof spaceId === "string" ? spaceId : undefined;
  const key = useSpaceSettingsKey(target);
  const focused = useIsFocused();
  const { t } = useI18n();
  if (!target || !botId || typeof botId !== "string")
    return (
      <Text style={{ color: native.secondaryLabel, padding: 20 }}>
        {t("This page isn't available")}
      </Text>
    );
  return focused ? (
    <ToolList key={JSON.stringify([key, botId])} spaceId={target} botId={botId} />
  ) : null;
}

// Apply just the switches touched on this screen, including any legacy aliases.
function mergeChanges(latest: string[], changes: Map<BuiltinToolName, boolean>) {
  const next = latest.filter((name) => {
    const aliases = disabledBuiltinToolSet([name]);
    for (const [tool, enabled] of changes) if (enabled && aliases.has(tool)) return false;
    return true;
  });
  const disabled = disabledBuiltinToolSet(next);
  for (const [name, enabled] of changes) if (!enabled && !disabled.has(name)) next.push(name);
  return next;
}

function ToolList({ spaceId, botId }: { spaceId: string; botId: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const navigation = useNavigation();
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [query, setQuery] = useState("");
  const [initial, setInitial] = useState<Set<string> | null>();
  const [changes, setChanges] = useState(new Map<BuiltinToolName, boolean>());
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const prompting = useRef(false);
  const exitAfterSave = useRef<(() => void) | null>(null);

  const read = useCallback(
    (bot: Bot) => {
      if (
        bot.id !== botId ||
        bot.spaceId !== spaceId ||
        bot.chatAccess?.kind === "member" ||
        !Array.isArray(bot.disabledBuiltinTools) ||
        !bot.disabledBuiltinTools.every((name) => typeof name === "string")
      )
        throw new Error("Invalid bot settings");
      return bot.disabledBuiltinTools;
    },
    [botId, spaceId],
  );

  useEffect(() => {
    let active = true;
    void rpc<Bot>("bots/get", { botId })
      .then(read)
      .then((names) => {
        if (active && isCurrent()) setInitial(disabledBuiltinToolSet(names));
      })
      .catch(() => {
        if (active && isCurrent()) setInitial(null);
      });
    return () => {
      active = false;
    };
  }, [attempt, botId, read, rpc, isCurrent]);

  // The close button, swipe and system back can all remove the parent settings sheet.
  usePreventRemove(changes.size > 0, ({ data }) => {
    if (saving.current || prompting.current || !isCurrent()) return;
    prompting.current = true;
    const leave = () => navigation.dispatch(data.action);
    Alert.alert(t("Save changes to tool access?"), undefined, [
      {
        text: t("Keep editing"),
        style: "cancel",
        onPress: () => {
          prompting.current = false;
        },
      },
      {
        text: t("Discard"),
        style: "destructive",
        onPress: () => {
          prompting.current = false;
          if (isCurrent() && !saving.current) leave();
        },
      },
      {
        text: t("Save"),
        onPress: () => {
          prompting.current = false;
          void save(leave);
        },
      },
    ]);
  });

  // Release the native dismissal guard before navigating after a verified write.
  useEffect(() => {
    if (changes.size || !exitAfterSave.current) return;
    const exit = exitAfterSave.current;
    exitAfterSave.current = null;
    if (isCurrent()) exit();
  }, [changes.size, isCurrent]);

  function closeAfterSave() {
    if (router.canGoBack()) router.back();
    else closeSettingsSheet();
  }

  async function save(exit = closeAfterSave) {
    if (!initial || !changes.size || saving.current || !isCurrent()) return;
    saving.current = true;
    setPending(true);
    try {
      const latest = read(await rpc<Bot>("bots/get", { botId }));
      if (!isCurrent()) return;
      const disabledBuiltinTools = mergeChanges(latest, changes);
      const saved = read(await rpc<Bot>("bots/update", { botId, disabledBuiltinTools }));
      const disabled = disabledBuiltinToolSet(saved);
      for (const [name, enabled] of changes)
        if (disabled.has(name) === enabled) throw new Error("Tool setting not applied");
      if (!isCurrent()) return;
      // A parent can decline the navigation. Future edits must compare against the saved list.
      exitAfterSave.current = exit;
      setInitial(disabled);
      setChanges(new Map());
    } catch {
      if (isCurrent()) Alert.alert(t("Could not save tool access"));
    } finally {
      saving.current = false;
      if (isCurrent()) setPending(false);
    }
  }

  if (initial === undefined) return <ActivityIndicator color={native.secondaryLabel} />;
  if (initial === null)
    return (
      <View style={{ padding: 16 }}>
        <SettingsGroup label={t("Could not load bot")}>
          <SettingsRow
            title={t("Retry")}
            accessibilityRole="button"
            onPress={() => {
              setInitial(undefined);
              setAttempt((attempt) => attempt + 1);
            }}
          />
        </SettingsGroup>
      </View>
    );

  const filter = query.trim().toLowerCase().replace(/\s+/g, "_");
  const labelFilter = filter.replaceAll("_", "");
  const visible = BUILTIN_TOOL_NAMES.filter(
    (name) =>
      name.includes(filter) ||
      (labelFilter && t(name).toLowerCase().replace(/\s+/g, "").includes(labelFilter)),
  ).sort((a, b) => Number(initial.has(b)) - Number(initial.has(a)) || a.localeCompare(b));
  return (
    <>
      <Stack.Screen
        options={{
          ...trailingHeaderOptions(t("Save"), () => void save(), pending || !changes.size),
          headerSearchBarOptions: {
            placeholder: t("Search"),
            hideWhenScrolling: false,
            autoCapitalize: "none",
            onChangeText: (event) => setQuery(event.nativeEvent.text),
            onClose: () => setQuery(""),
            onCancelButtonPress: () => setQuery(""),
          },
        }}
      />
      <FlatList
        style={{ flex: 1, backgroundColor: native.groupedCell }}
        data={visible}
        keyExtractor={(name) => name}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 40 }}
        windowSize={3}
        ItemSeparatorComponent={Separator}
        ListEmptyComponent={
          <Text style={{ textAlign: "center", color: native.secondaryLabel, padding: 24 }}>
            {t("No results")}
          </Text>
        }
        renderItem={({ item }) => (
          <SettingsSwitch
            label={t(item)}
            detail={filter && item.includes(filter) && t(item) !== item ? item : undefined}
            value={changes.get(item) ?? !initial.has(item)}
            disabled={pending}
            onChange={(enabled) => {
              if (saving.current || !isCurrent()) return;
              setChanges((previous) => {
                const next = new Map(previous);
                if (enabled === initial.has(item)) next.set(item, enabled);
                else next.delete(item);
                return next;
              });
            }}
          />
        )}
      />
    </>
  );
}

function Separator() {
  return (
    <View
      style={{
        height: StyleSheet.hairlineWidth,
        backgroundColor: native.separator,
        marginStart: 16,
      }}
    />
  );
}
