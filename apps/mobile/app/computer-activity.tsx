import type { ComputerCommandHistory } from "@rakazo/contracts";
import { ComputerCommandHistorySchema } from "@rakazo/contracts";
import { formatFileSize } from "@rakazo/core";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeActionButton } from "../components/native-action-button";
import { NativeSymbol } from "../components/native-symbol";
import { SettingsRow } from "../components/settings-group";
import { captureApiRequestContext, rpc } from "../lib/api";
import { useAppActive } from "../lib/app-active";
import { dateLocaleForUi, useI18n } from "../lib/i18n";
import { mobileScopeKey, subscribeMobileScope } from "../lib/mobile-scope";
import { native, useMobileTokens } from "../lib/native";

type Entry = ComputerCommandHistory[number];

export default function ComputerActivity() {
  const { botId } = useLocalSearchParams<{ botId?: string }>();
  const { t } = useI18n();
  const focused = useIsFocused();
  const active = useAppActive();
  const scope = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const [origin] = useState(scope);
  if (origin !== scope || typeof botId !== "string" || !botId)
    return <Text style={styles.notice}>{t("This page isn't available")}</Text>;
  return active && focused ? <History key={botId} botId={botId} scope={origin} /> : null;
}

function History({ botId, scope }: { botId: string; scope: string }) {
  const { t, locale } = useI18n();
  const tokens = useMobileTokens();
  const [rows, setRows] = useState<ComputerCommandHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Poll only while visible. The server returns a bounded, folded history window.
  const refresh = useCallback(
    async function load(manual = false) {
      if (request.current || scope !== mobileScopeKey()) return;
      clearTimeout(timer.current);
      const controller = new AbortController();
      request.current = controller;
      const current = () => request.current === controller && scope === mobileScopeKey();
      if (manual) setRefreshing(true);
      let interval = 15_000;
      try {
        const requestContext = await captureApiRequestContext();
        if (!current()) return;
        const result = await rpc<unknown>(
          "computer/commands",
          { botId },
          { requestContext, signal: controller.signal, timeoutMs: 10_000 },
        );
        if (!current()) return;
        const next = ComputerCommandHistorySchema.parse(result).reverse();
        if (next.some((row) => row.status === "running")) interval = 3_000;
        setRows(next);
        setSelected((id) => (next.some((row) => row.executionId === id) ? id : null));
        setFailed(false);
      } catch {
        if (current()) setFailed(true);
      } finally {
        if (current()) {
          request.current = null;
          setRefreshing(false);
          timer.current = setTimeout(() => void load(), interval);
        }
      }
    },
    [botId, scope],
  );

  useLayoutEffect(() => {
    void refresh();
    return () => {
      clearTimeout(timer.current);
      request.current?.abort();
      request.current = null;
    };
  }, [refresh]);

  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocaleForUi(locale), { dateStyle: "short", timeStyle: "short" }),
    [locale],
  );
  const labels = {
    shell: t("Command"),
    write_file: t("Write file"),
    attach_file: t("Attach file"),
    open_path: t("Open path"),
    launch_app: t("Launch app"),
  };
  function info(row: Entry) {
    const time = Date.parse(row.createdAt);
    const state =
      row.status === "running"
        ? t("Running")
        : row.exitCode
          ? t("Exit code {code}", { code: String(row.exitCode) })
          : row.bytes !== undefined
            ? formatFileSize(row.bytes)
            : t("Completed");
    return [state, Number.isFinite(time) ? date.format(time) : ""].filter(Boolean).join(" · ");
  }
  const detail = rows?.find((row) => row.executionId === selected);
  return (
    <>
      <FlatList
        data={rows ?? []}
        keyExtractor={(item) => item.executionId}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          flexGrow: 1,
          paddingBottom: 32,
          justifyContent: rows?.length ? "flex-start" : "center",
        }}
        // iOS positions the first row at a negative offset under a translucent header.
        // Pin only an older row the reader has actually scrolled down to.
        onScroll={({ nativeEvent }) => setScrolled(nativeEvent.contentOffset.y > 0)}
        scrollEventThrottle={120}
        maintainVisibleContentPosition={scrolled ? { minIndexForVisible: 0 } : undefined}
        onRefresh={() => void refresh(true)}
        refreshing={refreshing}
        ItemSeparatorComponent={Separator}
        renderItem={({ item }) => (
          <SettingsRow
            accessibilityRole="button"
            accessibilityLabel={[item.command, labels[item.kind], info(item)].join(", ")}
            title={item.command}
            detail={[labels[item.kind], info(item)].join(" · ")}
            leading={
              <NativeSymbol
                {...icons[item.kind]}
                color={item.exitCode ? tokens.destructive : tokens.mutedForeground}
              />
            }
            numberOfLines={2}
            chevron="right"
            onPress={() => setSelected(item.executionId)}
          />
        )}
        ListHeaderComponent={
          failed ? (
            <View style={{ alignItems: "center" }}>
              <Text accessibilityLiveRegion="polite" style={styles.notice}>
                {rows?.length ? t("Failed to refresh") : t("Could not load computer activity")}
              </Text>
              <NativeActionButton
                label={t("Retry")}
                disabled={refreshing}
                onPress={() => void refresh(true)}
                prominence="plain"
              />
            </View>
          ) : null
        }
        ListEmptyComponent={
          failed ? null : rows ? (
            <Text style={styles.notice}>{t("No computer activity yet")}</Text>
          ) : (
            <ActivityIndicator accessibilityLabel={t("Loading…")} />
          )
        }
      />
      {detail ? (
        <Modal
          visible
          animationType="slide"
          presentationStyle="pageSheet"
          onRequestClose={() => setSelected(null)}
        >
          <SafeAreaView
            style={{ flex: 1, backgroundColor: tokens.background }}
            accessibilityViewIsModal
          >
            <View style={styles.header}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text
                  accessibilityRole="header"
                  style={{ fontSize: 20, fontWeight: "600", color: tokens.foreground }}
                >
                  {labels[detail.kind]}
                </Text>
                <Text
                  style={{ color: detail.exitCode ? tokens.destructive : tokens.mutedForeground }}
                >
                  {info(detail)}
                </Text>
              </View>
              <NativeActionButton
                label={t("Close")}
                prominence="secondary"
                onPress={() => setSelected(null)}
              />
            </View>
            <ScrollView contentContainerStyle={{ padding: 20, gap: 14 }}>
              {detail.cwd && detail.cwd !== "." ? (
                <Text selectable style={{ color: tokens.mutedForeground }}>
                  {detail.cwd}
                </Text>
              ) : null}
              <Text
                selectable
                style={[styles.mono, { color: tokens.foreground, fontWeight: "600" }]}
              >
                {detail.command}
              </Text>
              {detail.output ? (
                <Text selectable style={[styles.mono, { color: tokens.foreground }]}>
                  {detail.output}
                </Text>
              ) : null}
            </ScrollView>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}

const icons = {
  shell: { ios: "terminal", android: "terminal-outline" },
  write_file: { ios: "doc.text", android: "document-text-outline" },
  attach_file: { ios: "paperclip", android: "attach-outline" },
  open_path: { ios: "folder", android: "folder-outline" },
  launch_app: { ios: "app", android: "apps-outline" },
} as const;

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

const styles = StyleSheet.create({
  notice: { color: native.secondaryLabel, padding: 20, textAlign: "center", fontSize: 16 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 16,
  },
  mono: {
    fontSize: 15,
    lineHeight: 21,
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
  },
});
