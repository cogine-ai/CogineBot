import { MenuView } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { native, useResolvedAppearance, useThemedStyles } from "../lib/native";
import { NativeSymbol } from "./native-symbol";

export type MenuPickerChoice = { key: string; label: string };

/** Native choice menu shared by rows with different layouts. */
export function MenuPickerMenu({
  label,
  choices,
  value,
  onChange,
  children,
}: {
  label: string;
  choices: readonly MenuPickerChoice[];
  value: string;
  onChange: (key: string) => void;
  children: ReactNode;
}) {
  const colorScheme = useResolvedAppearance();
  return (
    <MenuView
      actions={choices.map((choice) => ({
        // MenuView reports an empty id as the title, so prefix keys to keep "" distinct.
        id: `choice:${choice.key}`,
        title: choice.label,
        state: choice.key === value ? "on" : "off",
      }))}
      colorScheme={colorScheme}
      onPressAction={(event) => {
        const id = event.nativeEvent.event;
        if (id.startsWith("choice:")) onChange(id.slice("choice:".length));
      }}
      title={label}
    >
      {children}
    </MenuView>
  );
}

/** A list row that opens a native menu of choices; the current one carries the system checkmark. */
export function MenuPicker({
  label,
  choices,
  value,
  onChange,
  divider = false,
  displayValue,
  disabled = false,
  fullWidth = false,
}: {
  label: string;
  choices: readonly MenuPickerChoice[];
  value: string;
  onChange: (key: string) => void;
  divider?: boolean;
  displayValue?: string;
  disabled?: boolean;
  fullWidth?: boolean;
}) {
  const styles = useThemedStyles(createStyles);
  const [width, setWidth] = useState(0);
  const current =
    displayValue ??
    choices.find((choice) => choice.key === value)?.label ??
    choices[0]?.label ??
    "";
  const row = (
    <View
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityValue={{ text: current }}
      accessible
      style={[styles.row, divider && styles.divider, fullWidth && width > 0 && { width }]}
    >
      <Text style={styles.label}>{label}</Text>
      <Text numberOfLines={displayValue === undefined ? 1 : 2} style={styles.value}>
        {current}
      </Text>
      <NativeSymbol
        android="chevron-expand"
        color={native.tertiaryLabel}
        ios="chevron.up.chevron.down"
        size={13}
      />
    </View>
  );
  if (disabled) return row;
  const menu = (
    <MenuPickerMenu choices={choices} label={label} onChange={onChange} value={value}>
      {row}
    </MenuPickerMenu>
  );
  // The native menu measures its React Native trigger without a width constraint.
  return fullWidth ? (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>{menu}</View>
  ) : (
    menu
  );
}

function createStyles() {
  return StyleSheet.create({
    row: {
      minHeight: 52,
      paddingHorizontal: 16,
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    divider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: native.separator,
    },
    label: {
      color: native.label,
      fontSize: 16,
    },
    value: {
      flex: 1,
      color: native.secondaryLabel,
      textAlign: "right",
      fontSize: 16,
    },
  });
}
