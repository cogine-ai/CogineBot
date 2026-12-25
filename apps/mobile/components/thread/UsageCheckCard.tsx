import { usageCheckView } from "@rakazo/chat-ui/usage-check";
import type { UsageCheck } from "@rakazo/contracts";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useI18n } from "../../lib/i18n";
import { useMobileTokens } from "../../lib/native";
import { NativeSymbol } from "../native-symbol";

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
    spike: (actual, usual) =>
      t("I used {actual} tokens in the last 24 hours, up from {usual} per active day.", {
        actual,
        usual,
      }),
  });
  const muted = { color: tokens.mutedForeground, fontSize: 13 };
  const text = { color: tokens.foreground, fontSize: 15 };
  if (view.empty) return <Text style={text}>{view.empty}</Text>;
  return (
    <View
      style={{
        gap: 12,
        padding: 14,
        backgroundColor: tokens.card,
        borderRadius: 16,
        borderColor: tokens.border,
        borderWidth: 1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <NativeSymbol
          ios="waveform.path.ecg"
          android="pulse-outline"
          size={16}
          color={tokens.mutedForeground}
        />
        <Text style={{ ...text, fontWeight: "600", flex: 1 }}>{view.title}</Text>
        {check.automatic ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            hitSlop={10}
            onPress={() => setExpanded((value) => !value)}
          >
            <Text style={muted}>{expanded ? view.period : t("Details")}</Text>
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
      {view.notice && <Text style={{ ...text, lineHeight: 22 }}>{view.notice}</Text>}
      {expanded && (
        <>
          <View
            style={{
              flexDirection: "row",
              gap: 8,
              backgroundColor: tokens.muted,
              borderRadius: 12,
              padding: 12,
            }}
          >
            {view.stats.map(({ label, value }, index) => (
              <View key={label} style={{ gap: 4, flex: index === 0 ? 1.5 : 1 }}>
                <Text style={muted}>{label}</Text>
                <Text
                  style={{
                    ...text,
                    fontSize: 18,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {value}
                </Text>
              </View>
            ))}
          </View>
          {view.rows.map(({ label, value }) => (
            <View key={label} style={{ flexDirection: "row", gap: 12, alignItems: "center" }}>
              <Text style={{ ...muted, flex: 1 }}>{label}</Text>
              <Text style={text}>{value}</Text>
            </View>
          ))}
          {view.missing && <Text style={muted}>{view.missing}</Text>}
        </>
      )}
    </View>
  );
}
