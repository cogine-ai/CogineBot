import type { UsageRecordsPage } from "@rakazo/contracts";
import { UsageRecordsPageSchema } from "@rakazo/contracts";
import { formatUsageSharePercent, primaryUsageHotspot } from "@rakazo/core";
import { Stack, useIsFocused, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Platform, StyleSheet, Text, View } from "react-native";
import { NativeActionButton } from "../../components/native-action-button";
import { SettingsRow } from "../../components/settings-group";
import { validTimezone } from "../../lib/account-timezone";
import { dateLocaleForUi, useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";
import { useSpaceSettings, useSpaceSettingsKey } from "../../lib/space-settings";

export default function Usage() {
  const params = useLocalSearchParams<{ spaceId?: string; timezone?: string }>();
  const spaceId = typeof params.spaceId === "string" ? params.spaceId : undefined;
  const key = useSpaceSettingsKey(spaceId);
  const [origin] = useState(key);
  const focused = useIsFocused();
  const { t } = useI18n();
  if (!spaceId || origin !== key)
    return <Text style={styles.notice}>{t("This page isn't available")}</Text>;
  return focused ? <UsageRecords spaceId={spaceId} timezone={params.timezone} /> : null;
}

type Load = "refresh" | "more";

function UsageRecords({ spaceId, timezone }: { spaceId: string; timezone?: string }) {
  const { t, locale } = useI18n();
  const { rpc, isCurrent } = useSpaceSettings(spaceId);
  const [page, setPage] = useState<UsageRecordsPage | null>(null);
  const [loading, setLoading] = useState<Load | null>("refresh");
  const [failure, setFailure] = useState<Load | null>(null);
  const [listKey, setListKey] = useState(0);
  const active = useRef<AbortController | null>(null);
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocaleForUi(locale), {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: validTimezone(timezone) ? timezone : undefined,
      }),
    [locale, timezone],
  );
  const number = useMemo(() => new Intl.NumberFormat(dateLocaleForUi(locale)), [locale]);

  const load = useCallback(
    async (cursor?: UsageRecordsPage["nextCursor"]) => {
      if (active.current || !isCurrent()) return;
      const request = new AbortController();
      active.current = request;
      const current = () => active.current === request && isCurrent();
      const operation = cursor ? "more" : "refresh";
      setLoading(operation);
      setFailure(null);
      try {
        const raw = await rpc<unknown>("usage/records", cursor ? { cursor } : {}, {
          signal: request.signal,
        });
        if (!current()) return;
        const next = UsageRecordsPageSchema.parse(raw);
        setPage((previous) =>
          cursor && previous
            ? {
                records: [...previous.records, ...next.records],
                nextCursor: next.nextCursor,
                hotspots: next.hotspots ?? previous.hotspots,
              }
            : next,
        );
      } catch {
        if (current()) setFailure(operation);
      } finally {
        if (current()) {
          active.current = null;
          setLoading(null);
        }
      }
    },
    [rpc, isCurrent],
  );

  useEffect(() => {
    void load();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [load]);

  const pagingAction =
    page?.nextCursor || failure ? (
      <View style={{ padding: 16, alignItems: "center" }}>
        {failure ? (
          <Text accessibilityRole="alert" style={styles.notice}>
            {t("Could not load usage records")}
          </Text>
        ) : null}
        <NativeActionButton
          label={failure ? t("Retry") : t("Load more")}
          busy={loading === "more"}
          disabled={!!loading}
          prominence="plain"
          onPress={() => void load(failure === "refresh" ? undefined : page?.nextCursor)}
        />
      </View>
    ) : null;
  const hotspots = page?.hotspots;
  const hotspotDriver = primaryUsageHotspot(hotspots);
  const hotspotsCard =
    hotspots && hotspots.totalTokens > 0 && hotspots.bots.length > 0 ? (
      <View
        testID="usage-hotspots"
        style={{
          marginHorizontal: 16,
          marginTop: 12,
          marginBottom: 8,
          borderRadius: 14,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: native.separator,
          backgroundColor: native.fill,
          padding: 12,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: native.secondaryLabel }}>
            {t("Top bots · last {days} days", { days: hotspots.windowDays })}
          </Text>
          <Text style={{ fontSize: 12.5, color: native.secondaryLabel }}>
            {number.format(hotspots.totalTokens)}
          </Text>
        </View>
        {hotspots.bots.map((entry) => {
          const label =
            entry.botId === null ? t("Other usage") : (entry.botName ?? t("Deleted bot"));
          const percent = formatUsageSharePercent(entry.share);
          return (
            <View key={entry.botId ?? "__unattributed__"} style={{ gap: 4 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <Text
                  numberOfLines={1}
                  style={{ flex: 1, fontSize: 13.5, fontWeight: "500", color: native.label }}
                >
                  {label}
                </Text>
                <Text style={{ fontSize: 12.5, color: native.secondaryLabel }}>
                  {number.format(entry.totalTokens)} · {percent}%
                </Text>
              </View>
              <View
                style={{
                  height: 5,
                  borderRadius: 999,
                  backgroundColor: native.separator,
                  overflow: "hidden",
                }}
              >
                <View
                  style={{
                    height: "100%",
                    width: `${Math.max(2, percent)}%`,
                    borderRadius: 999,
                    backgroundColor: native.label,
                  }}
                />
              </View>
            </View>
          );
        })}
        {hotspotDriver ? (
          <Text
            testID="usage-hotspot-warning"
            style={{
              marginTop: 4,
              fontSize: 12.5,
              lineHeight: 18,
              fontWeight: "500",
              color: native.label,
            }}
          >
            {t(
              "{bot} used {percent}% of tokens in the last {days} days. Check its routines if quota runs low.",
              {
                bot: hotspotDriver.botName ?? t("Deleted bot"),
                percent: formatUsageSharePercent(hotspotDriver.share),
                days: hotspots.windowDays,
              },
            )}
          </Text>
        ) : null}
      </View>
    ) : null;
  const listHeader =
    failure === "refresh" || hotspotsCard ? (
      <>
        {failure === "refresh" ? pagingAction : null}
        {hotspotsCard}
      </>
    ) : null;
  return (
    <>
      {Platform.OS === "ios" ? (
        <Stack.Screen
          options={{
            unstable_headerRightItems: () => [
              {
                type: "button",
                label: t("Refresh"),
                icon: { type: "sfSymbol", name: "arrow.clockwise" },
                disabled: !!loading,
                onPress: () => {
                  // Reset the native inset and offset even when the old list is scrolled to the end.
                  setListKey((key) => key + 1);
                  void load();
                },
              },
            ],
          }}
        />
      ) : null}
      <FlatList
        key={listKey}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          flexGrow: 1,
          paddingBottom: 32,
          justifyContent: !page?.records.length ? "center" : "flex-start",
        }}
        data={page?.records ?? []}
        keyExtractor={(item) => item.id}
        refreshing={!!page && loading === "refresh"}
        onRefresh={Platform.OS === "ios" ? undefined : () => void load()}
        ItemSeparatorComponent={Separator}
        renderItem={({ item }) => (
          <SettingsRow
            accessible
            title={item.model}
            detail={[
              item.provider !== item.model ? item.provider : "",
              date.format(new Date(item.createdAt)),
            ]
              .filter(Boolean)
              .join("\n")}
            value={
              item.totalTokens === null
                ? t("Not recorded")
                : t("{count} tokens", { count: number.format(item.totalTokens) })
            }
          />
        )}
        ListEmptyComponent={
          !page && loading ? (
            <ActivityIndicator accessibilityLabel={t("Loading…")} style={{ marginTop: 28 }} />
          ) : page && !failure ? (
            <Text style={styles.notice}>{t("No usage records")}</Text>
          ) : null
        }
        ListHeaderComponent={listHeader}
        ListFooterComponent={failure === "refresh" ? null : pagingAction}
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

const styles = StyleSheet.create({
  notice: { color: native.secondaryLabel, padding: 20, textAlign: "center", fontSize: 16 },
});
