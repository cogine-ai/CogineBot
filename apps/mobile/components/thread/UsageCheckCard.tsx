import { usageCheckView } from "@rakazo/chat-ui/usage-check";
import type { UsageCheck } from "@rakazo/contracts";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../lib/i18n";
import { useMobileTokens } from "../../lib/native";
import { NativeSymbol } from "../native-symbol";

const rowIcons = {
  routine: { ios: "repeat", android: "repeat" },
  first: { ios: "bolt", android: "flash-outline" },
  queue: { ios: "hourglass", android: "hourglass-outline" },
  longest: { ios: "clock", android: "time-outline" },
} as const;

export function UsageCheckCard({ check }: { check: UsageCheck }) {
  const { t, locale } = useI18n();
  const tokens = useMobileTokens();
  const [expanded, setExpanded] = useState(!check.automatic);
  const view = usageCheckView(check, locale, {
    title: t("Usage and performance"),
    period: t("Last 7 days"),
    tokens: t("Recorded tokens"),
    runs: t("Runs"),
    failed: t("Failed"),
    unknown: t("Not recorded"),
    empty: t("No runs or usage recorded in this chat in the last 7 days."),
    first: t("Median first reply"),
    queue: t("Median queue time"),
    longest: t("Longest run"),
    routine: t("Routine tokens"),
    missing: (count) => t("Missing token totals ({count})", { count }),
    failures: (failed, total) =>
      t(
        "In the last 24 hours, {failed} of {total} runs failed. Check the latest failure before retrying.",
        { failed, total },
      ),
    slow: (slow, total) =>
      t(
        "In the last 24 hours, {slow} of {total} first replies took at least 30 seconds. Check the queue time.",
        { slow, total },
      ),
    spike: t("Token usage"),
    recent: t("Last 24 hours"),
    baseline: t("Avg. per active day"),
  });
  const muted = { color: tokens.mutedForeground, fontSize: 13 };
  const text = { color: tokens.foreground, fontSize: 15 };
  const { comparison } = view;
  if (view.empty) return <Text style={text}>{view.empty}</Text>;
  const insight = comparison ? (
    <View style={{ gap: 10 }}>
      <View style={styles.line}>
        <Text style={[styles.value, { color: tokens.foreground }]}>{comparison.title}</Text>
        <View style={[styles.factor, { backgroundColor: tokens.border }]}>
          <NativeSymbol
            ios="arrow.up.right"
            android="trending-up"
            size={13}
            color={tokens.foreground}
          />
          <Text style={[styles.value, { fontSize: 12, color: tokens.foreground }]}>
            {comparison.multiple}
          </Text>
        </View>
      </View>
      {comparison.bars.map(({ label, value, fraction }) => (
        <View key={label} style={styles.line}>
          <Text style={[muted, { flex: 1.35 }]}>{label}</Text>
          <View style={[styles.track, { backgroundColor: tokens.border }]}>
            <View
              style={{
                width: `${fraction * 100}%`,
                height: 6,
                borderRadius: 3,
                backgroundColor: fraction === 1 ? tokens.foreground : tokens.mutedForeground,
              }}
            />
          </View>
          <Text
            adjustsFontSizeToFit
            numberOfLines={1}
            style={[styles.value, { color: tokens.foreground, flex: 1, textAlign: "right" }]}
          >
            {value}
          </Text>
        </View>
      ))}
    </View>
  ) : view.notice ? (
    <View style={[styles.line, { alignItems: "flex-start" }]}>
      <NativeSymbol
        ios={check.alert === "failures" ? "exclamationmark.circle" : "timer"}
        android={check.alert === "failures" ? "alert-circle-outline" : "timer-outline"}
        size={16}
        color={check.alert === "failures" ? tokens.destructive : tokens.warning}
      />
      <Text style={{ color: tokens.foreground, flex: 1, fontSize: 14, lineHeight: 20 }}>
        {view.notice}
      </Text>
    </View>
  ) : null;
  const automatic = check.automatic && Boolean(insight);

  return (
    <View style={[styles.card, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
      <View style={{ padding: 16, gap: 16 }}>
        <View style={styles.line}>
          <NativeSymbol
            ios="chart.bar.fill"
            android="bar-chart"
            size={17}
            color={tokens.foreground}
          />
          <Text style={{ ...text, fontWeight: "600", flex: 1 }}>{view.title}</Text>
          {automatic ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              style={styles.line}
              hitSlop={10}
              onPress={() => setExpanded((previous) => !previous)}
            >
              <Text style={muted}>{expanded ? t("Show less") : t("Details")}</Text>
              <NativeSymbol
                ios={expanded ? "chevron.up" : "chevron.down"}
                android={expanded ? "chevron-up" : "chevron-down"}
                size={12}
                color={tokens.mutedForeground}
              />
            </Pressable>
          ) : (
            <Text style={muted}>{view.period}</Text>
          )}
        </View>
        {automatic && insight}
        {(!automatic || expanded) && (
          <>
            <View>
              {automatic && (
                <View style={[styles.line, { marginBottom: 8 }]}>
                  <Text style={[muted, { fontSize: 12, fontWeight: "500" }]}>{view.period}</Text>
                  <View
                    style={{
                      flex: 1,
                      height: StyleSheet.hairlineWidth,
                      backgroundColor: tokens.border,
                    }}
                  />
                </View>
              )}
              <View style={styles.stats}>
                {view.stats.map(({ key, label, value }) => (
                  <View key={key} style={{ gap: 4, flex: key === "tokens" ? 1.85 : 1 }}>
                    <Text
                      adjustsFontSizeToFit
                      numberOfLines={1}
                      style={[
                        styles.number,
                        {
                          fontSize:
                            key === "tokens" && (check.tokens === null || value.length > 9)
                              ? 17
                              : 24,
                          color:
                            key === "failed" && check.failed > 0
                              ? tokens.destructive
                              : tokens.foreground,
                        },
                      ]}
                    >
                      {value}
                    </Text>
                    <Text style={[muted, { fontSize: 12 }]}>{label}</Text>
                  </View>
                ))}
              </View>
              {view.missing && (
                <Text style={[muted, { fontSize: 12, marginTop: 8 }]}>{view.missing}</Text>
              )}
            </View>
            {view.rows.length > 0 && (
              <View style={[styles.divider, { gap: 12, borderColor: tokens.border }]}>
                {view.rows.map(({ key, label, value }) => (
                  <View key={key} style={styles.line}>
                    <NativeSymbol {...rowIcons[key]} size={15} color={tokens.mutedForeground} />
                    <Text style={[muted, { flex: 1 }]}>{label}</Text>
                    <Text style={[styles.value, { color: tokens.foreground }]}>{value}</Text>
                  </View>
                ))}
              </View>
            )}
          </>
        )}
      </View>
      {!automatic && insight && (
        <View
          style={[
            styles.divider,
            { padding: 16, backgroundColor: tokens.muted, borderColor: tokens.border },
          ]}
        >
          {insight}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 16, overflow: "hidden" },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
  stats: { flexDirection: "row", gap: 8 },
  number: {
    fontSize: 24,
    lineHeight: 30,
    letterSpacing: -0.6,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  value: { fontSize: 13, fontWeight: "500", fontVariant: ["tabular-nums"] },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 14 },
  factor: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 6,
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  track: { flex: 1.6, height: 6, borderRadius: 3 },
});
