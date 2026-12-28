import type { ModelPickerItem } from "@rakazo/core";
import { modelPickerRows } from "@rakazo/core";
import { useRef, useState } from "react";
import {
  FlatList,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useI18n } from "../lib/i18n";
import { native, useThemedStyles } from "../lib/native";
import { NativeActionButton } from "./native-action-button";
import { NativeSymbol } from "./native-symbol";

type Props = {
  label: string;
  models: ModelPickerItem[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  displayValue?: string;
};

export function ModelPicker(props: Props) {
  const { label, models, value, disabled, displayValue } = props;
  const styles = useThemedStyles(createStyles);
  const [open, setOpen] = useState(false);
  const current = displayValue ?? models.find((item) => item.id === value)?.label ?? "";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityValue={{ text: current }}
        accessibilityState={{ disabled: !!disabled }}
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.row,
          pressed && styles.pressed,
          disabled && styles.disabled,
        ]}
      >
        <Text style={styles.title}>{label}</Text>
        <Text numberOfLines={2} style={styles.value}>
          {current}
        </Text>
        <NativeSymbol
          android="chevron-expand"
          ios="chevron.up.chevron.down"
          color={native.tertiaryLabel}
          size={13}
        />
      </Pressable>
      {open ? <ModelPickerSheet {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function ModelPickerSheet({
  label,
  models,
  value,
  disabled,
  onChange,
  onClose,
}: Props & { onClose: () => void }) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const list = useRef<FlatList<ModelPickerItem>>(null);
  const { visible, firstUndated, canExpand, searching } = modelPickerRows(
    models,
    value,
    query,
    expanded,
  );
  const reset = () => list.current?.scrollToOffset({ offset: 0, animated: false });
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        accessibilityViewIsModal
        style={[
          styles.page,
          { paddingTop: Platform.OS === "ios" ? 8 : insets.top + 8, paddingBottom: insets.bottom },
        ]}
      >
        <View style={styles.row}>
          <Text accessibilityRole="header" style={[styles.name, styles.bold]}>
            {label}
          </Text>
          <NativeActionButton label={t("Cancel")} prominence="plain" onPress={onClose} />
        </View>
        <TextInput
          accessibilityLabel={t("Search models")}
          placeholder={t("Search models")}
          placeholderTextColor={native.tertiaryLabel}
          autoCorrect={false}
          autoCapitalize="none"
          clearButtonMode="while-editing"
          style={styles.search}
          value={query}
          onChangeText={(text) => {
            setQuery(text);
            reset();
          }}
        />
        <FlatList
          ref={list}
          data={visible}
          keyExtractor={(item) => item.id}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          keyboardDismissMode="on-drag"
          ListEmptyComponent={
            <Text accessibilityLiveRegion="polite" style={styles.group}>
              {t("No matching models")}
            </Text>
          }
          ListFooterComponent={
            canExpand && !searching ? (
              <NativeActionButton
                fill
                prominence="plain"
                label={expanded ? t("Show less") : t("Show more")}
                onPress={() => {
                  if (expanded) reset();
                  setExpanded(!expanded);
                }}
              />
            ) : null
          }
          renderItem={({ item }) => {
            const selected = item.id === value;
            const id = item.modelId ?? item.id;
            const blocked = !!disabled || !!item.disabled;
            return (
              <>
                {item === firstUndated ? (
                  <Text style={styles.group}>{t("Release date unknown")}</Text>
                ) : null}
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled: blocked }}
                  disabled={blocked}
                  style={({ pressed }) => [
                    styles.row,
                    pressed && styles.pressed,
                    blocked && styles.disabled,
                  ]}
                  onPress={() => {
                    if (blocked) return;
                    onClose();
                    if (!selected) onChange(item.id);
                  }}
                >
                  <View style={styles.copy}>
                    <Text style={[styles.name, selected && styles.bold]}>{item.label}</Text>
                    {!item.fixed && id !== item.label ? (
                      <Text style={styles.detail}>{id}</Text>
                    ) : null}
                  </View>
                  {item.releaseDate ? <Text style={styles.detail}>{item.releaseDate}</Text> : null}
                  <View style={styles.check}>
                    {selected ? (
                      <NativeSymbol
                        ios="checkmark"
                        android="checkmark"
                        size={17}
                        color={native.label}
                      />
                    ) : null}
                  </View>
                </Pressable>
              </>
            );
          }}
        />
      </View>
    </Modal>
  );
}

function createStyles() {
  return StyleSheet.create({
    page: { flex: 1, backgroundColor: native.page },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      minHeight: 52,
      paddingVertical: 8,
      paddingHorizontal: 16,
    },
    copy: { flex: 1, gap: 3 },
    check: { width: 18 },
    title: { color: native.label, fontSize: 16, flexShrink: 1 },
    name: { color: native.label, fontSize: 16, flexGrow: 1, flexShrink: 1 },
    bold: { fontWeight: "600" },
    value: { flex: 1, textAlign: "right", color: native.secondaryLabel, fontSize: 16 },
    detail: { color: native.secondaryLabel, fontSize: 12, fontVariant: ["tabular-nums"] },
    group: { padding: 16, color: native.secondaryLabel, fontSize: 14 },
    disabled: { opacity: 0.5 },
    pressed: { backgroundColor: native.fillPressed },
    search: {
      color: native.label,
      fontSize: 16,
      backgroundColor: native.fill,
      marginHorizontal: 16,
      marginBottom: 10,
      paddingHorizontal: 12,
      height: 42,
      borderRadius: 11,
    },
  });
}
