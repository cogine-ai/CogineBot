import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { currentApiBase } from "../../lib/api";
import type { ChartBlock } from "../../lib/chat-chart";
import { chartDocument, chartTitle } from "../../lib/chat-chart";
import { useI18n } from "../../lib/i18n";
import { threadCardWidth } from "../../lib/message-presentation";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native";
import { loadPageRuntime } from "../../lib/page-runtime";
import { pageScopeKey, subscribePageScope } from "../../lib/pages";
import { GlassIconButton } from "../glass-icon-button";
import { NativeActionButton } from "../native-action-button";
import { NativeSymbol } from "../native-symbol";
import { useNearThreadViewport } from "../pages/page-card";
import { PageFrame } from "../pages/page-frame";
import type { MessageActionProps } from "./MessageRow";

type ChartProps = { block: ChartBlock; actionProps: MessageActionProps };

export function ChartCard({ block, actionProps }: ChartProps) {
  const { t, locale } = useI18n();
  const tokens = useMobileTokens();
  const { width } = useWindowDimensions();
  const near = useNearThreadViewport();
  const [expanded, setExpanded] = useState(false);
  const scope = useSyncExternalStore(subscribePageScope, pageScopeKey, pageScopeKey);
  const [owner] = useState(scope);
  const enabled = scope === owner && (near || expanded);
  const theme = useResolvedAppearance();
  const [runtime, setRuntime] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setRuntime(undefined);
      return;
    }
    let active = true;
    async function load() {
      let text: string | null;
      try {
        text = await loadPageRuntime(currentApiBase());
      } catch {
        text = null;
      }
      if (active && scope === pageScopeKey()) setRuntime(text);
    }
    void load();
    return () => {
      active = false;
    };
  }, [scope, enabled, attempt]);

  // The expanded view reuses the preview even if connectivity changes after the first draw.
  const unavailable = t("Could not display chart");
  const document = useMemo(() => {
    if (!runtime) return runtime;
    try {
      return chartDocument(runtime, block, theme, locale, unavailable);
    } catch {
      return null;
    }
  }, [runtime, block, theme, locale, unavailable]);
  if (scope !== owner) return null;

  function renderChart(inSheet: boolean) {
    if (document === null) {
      return (
        <View style={styles.center}>
          <Text style={{ color: tokens.mutedForeground }}>{unavailable}</Text>
          {inSheet ? (
            <NativeActionButton
              label={t("Retry")}
              prominence="secondary"
              onPress={() => {
                setRuntime(undefined);
                setAttempt((n) => n + 1);
              }}
            />
          ) : null}
        </View>
      );
    }
    if (!document)
      return (
        <View style={styles.center}>
          <ActivityIndicator />
        </View>
      );
    // Plot handles pointer events locally. Leave the native page-action bridge disabled.
    return (
      <PageFrame
        document={document}
        documentKey={String(attempt)}
        background={tokens.card}
        scrollEnabled={inSheet}
        isCurrent={() => scope === pageScopeKey()}
        onError={() => setRuntime(null)}
      />
    );
  }

  const title = chartTitle(block) || t("Chart");
  const close = () => setExpanded(false);
  return (
    <>
      <Pressable
        {...actionProps}
        accessibilityRole="button"
        accessibilityLabel={t("Expand chart {title}", { title })}
        onPress={() => setExpanded(true)}
        style={[
          styles.card,
          {
            width: threadCardWidth(width),
            backgroundColor: tokens.card,
            borderColor: tokens.border,
          },
        ]}
      >
        <View style={styles.header}>
          <Text numberOfLines={2} style={[styles.title, { color: tokens.foreground }]}>
            {title}
          </Text>
          <NativeSymbol
            ios="arrow.up.left.and.arrow.down.right"
            android="expand-outline"
            size={16}
            color={tokens.mutedForeground}
          />
        </View>
        <View
          style={styles.preview}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {near ? renderChart(false) : null}
        </View>
      </Pressable>
      {expanded ? (
        <Modal
          visible
          presentationStyle="pageSheet"
          animationType="slide"
          onRequestClose={close}
          allowSwipeDismissal
        >
          <SafeAreaProvider style={{ backgroundColor: tokens.card }}>
            <SafeAreaView style={styles.sheet}>
              <View style={styles.header}>
                <Text
                  accessibilityRole="header"
                  numberOfLines={3}
                  style={[styles.title, { color: tokens.foreground }]}
                >
                  {title}
                </Text>
                <GlassIconButton
                  accessibilityLabel={t("Close")}
                  ios="xmark"
                  android="close"
                  onPress={close}
                />
              </View>
              {renderChart(true)}
            </SafeAreaView>
          </SafeAreaProvider>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    maxWidth: "100%",
    padding: 12,
    gap: 10,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 4 },
  title: { fontSize: 17, fontWeight: "600", flex: 1 },
  preview: { height: 224 },
  sheet: { flex: 1, padding: 14, gap: 16 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
});
