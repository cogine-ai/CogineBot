import DateTimePicker from "@expo/ui/community/datetime-picker";
import { RunStatus } from "@rakazo/contracts";
import type { ActivityListFilters } from "@rakazo/core";
import { activityFiltersActive, emptyActivityFilters } from "@rakazo/core";
import { useState } from "react";
import { Platform, TextInput, View } from "react-native";
import { activityStatusLabel } from "../lib/activity";
import { dateLocaleForUi, useI18n } from "../lib/i18n";
import { native } from "../lib/native";
import { MenuPicker } from "./menu-picker";
import { NativeActionButton } from "./native-action-button";
import { NativeDisclosure } from "./native-disclosure";
import { NativeSwitch } from "./native-switch";
import { SettingsGroup, SettingsRow } from "./settings-group";

function localDay(date: Date) {
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function DateBound({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: string;
  min?: string;
  max?: string;
  onChange: (value: string) => void;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  function setDay(date: Date) {
    const day = localDay(date);
    onChange(min && day < min ? min : max && day > max ? max : day);
  }
  return (
    <SettingsRow
      title={label}
      trailing={
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          {value && Platform.OS !== "ios" ? (
            <NativeActionButton
              label={value}
              accessibilityLabel={`${label} ${value}`}
              onPress={() => setOpen(true)}
            />
          ) : null}
          {value && (Platform.OS === "ios" || open) ? (
            <DateTimePicker
              mode="date"
              display={Platform.OS === "ios" ? "compact" : "default"}
              value={new Date(`${value}T12:00:00`)}
              minimumDate={min ? new Date(`${min}T00:00:00`) : undefined}
              maximumDate={max ? new Date(`${max}T23:59:59.999`) : undefined}
              locale={dateLocaleForUi(locale)}
              style={{ width: 140, maxWidth: "100%" }}
              positiveButton={{ label: t("Done") }}
              onDismiss={() => setOpen(false)}
              onValueChange={(_, date) => {
                setOpen(false);
                setDay(date);
              }}
            />
          ) : null}
          <NativeSwitch
            accessibilityLabel={label}
            value={!!value}
            onValueChange={(enabled) => {
              setOpen(false);
              if (enabled) setDay(new Date());
              else onChange("");
            }}
          />
        </View>
      }
    />
  );
}

export function ActivityFilters({
  filters,
  onChange,
  count,
}: {
  filters: ActivityListFilters;
  onChange: (value: ActivityListFilters) => void;
  count: number;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const active = activityFiltersActive(filters);
  const { dateRange } = filters;
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
      <NativeDisclosure
        label={active ? `${t("Filter activity")} · ${count}` : t("Filter activity")}
        expanded={expanded}
        onExpandedChange={setExpanded}
      >
        <TextInput
          placeholder={t("Search runs")}
          accessibilityLabel={t("Search runs")}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          value={filters.query}
          returnKeyType="search"
          onChangeText={(query) => onChange({ ...filters, query })}
          style={{
            marginTop: 8,
            minHeight: 44,
            backgroundColor: native.fill,
            borderRadius: 12,
            fontSize: 17,
            color: native.label,
            paddingHorizontal: 14,
          }}
        />
        <SettingsGroup>
          <MenuPicker
            fullWidth
            label={t("Status")}
            choices={[
              { key: "all", label: t("All") },
              ...RunStatus.options.map((status) => ({
                key: status,
                label: activityStatusLabel(status),
              })),
            ]}
            value={filters.status}
            onChange={(status) =>
              onChange({ ...filters, status: status === "all" ? status : RunStatus.parse(status) })
            }
          />
          <DateBound
            label={t("Start date")}
            value={dateRange.from}
            max={dateRange.to}
            onChange={(from) => onChange({ ...filters, dateRange: { ...dateRange, from } })}
          />
          <DateBound
            label={t("End date")}
            value={dateRange.to}
            min={dateRange.from}
            onChange={(to) => onChange({ ...filters, dateRange: { ...dateRange, to } })}
          />
          {active ? (
            <SettingsRow
              accessibilityRole="button"
              title={t("Clear filters")}
              onPress={() => onChange(emptyActivityFilters())}
            />
          ) : null}
        </SettingsGroup>
      </NativeDisclosure>
    </View>
  );
}
