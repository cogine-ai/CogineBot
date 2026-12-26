import type { TablePreview } from "@rakazo/core";
import * as Clipboard from "expo-clipboard";
import { useMemo, useState } from "react";
import {
  Alert,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { GlassIconButton } from "./glass-icon-button";

type Cell = { address: string; value: string };

function columnName(index: number) {
  const letter = String.fromCharCode(65 + (index % 26));
  return index < 26 ? letter : String.fromCharCode(64 + Math.floor(index / 26)) + letter;
}

function CellSheet({ cell, close }: { cell: Cell; close: () => void }) {
  const { t } = useI18n();
  const colors = useMobileTokens();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      if (!(await Clipboard.setStringAsync(cell.value))) throw new Error("Copy failed");
      setCopied(true);
    } catch {
      Alert.alert(t("Could not copy"), t("Try again."));
    }
  }
  return (
    <Modal
      animationType="slide"
      presentationStyle="pageSheet"
      allowSwipeDismissal
      onRequestClose={close}
    >
      <View style={[styles.sheet, { backgroundColor: colors.background }]}>
        <View style={styles.actions}>
          <Text style={[styles.title, { color: colors.foreground }]}>{cell.address}</Text>
          <GlassIconButton
            accessibilityLabel={copied ? t("Copied") : t("Copy")}
            ios={copied ? "checkmark" : "doc.on.doc"}
            android={copied ? "checkmark" : "copy-outline"}
            onPress={() => void copy()}
          />
          <GlassIconButton
            accessibilityLabel={t("Close")}
            ios="xmark"
            android="close"
            onPress={close}
          />
        </View>
        <ScrollView contentContainerStyle={styles.value}>
          <Text selectable style={{ color: colors.foreground, fontSize: 17, lineHeight: 25 }}>
            {cell.value}
          </Text>
        </ScrollView>
      </View>
    </Modal>
  );
}

export function TableArtifactPreview({ table }: { table: TablePreview }) {
  const { t } = useI18n();
  const colors = useMobileTokens();
  const [cell, setCell] = useState<Cell | null>(null);
  const widths = useMemo(
    () =>
      Array.from({ length: table.columns }, (_, index) => {
        const length = Math.max(
          0,
          ...table.rows.slice(0, 20).map((row) => row[index]?.length ?? 0),
        );
        return Math.min(232, Math.max(104, 28 + length * 9));
      }),
    [table],
  );
  const header = table.rows[0];
  if (!header)
    return (
      <View style={styles.empty}>
        <Text style={{ color: colors.mutedForeground }}>
          {table.truncated ? t("No complete rows to preview.") : t("Empty table")}
        </Text>
      </View>
    );

  function renderRow(row: string[], index: number) {
    const heading = index === 0;
    return (
      <View
        style={[
          styles.row,
          { borderColor: colors.border, backgroundColor: heading ? colors.muted : colors.card },
        ]}
      >
        <Text style={[styles.number, { color: colors.mutedForeground }]}>{index + 1}</Text>
        {widths.map((width, column) => {
          const value = row[column] ?? "";
          const address = columnName(column) + (index + 1);
          const label = value.slice(0, 120).replace(/\s+/g, " ");
          return (
            <Pressable
              key={address}
              accessibilityRole="button"
              accessibilityLabel={`${address}, ${label}`}
              onPress={() => setCell({ address, value })}
              style={({ pressed }) => [
                styles.cell,
                {
                  width,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.secondary : undefined,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foreground,
                  fontSize: 14,
                  fontWeight: heading ? "600" : "400",
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  }

  return (
    <View style={styles.frame}>
      <View style={[styles.grid, { borderColor: colors.border, backgroundColor: colors.card }]}>
        <ScrollView horizontal nestedScrollEnabled contentContainerStyle={styles.content}>
          <View style={styles.content}>
            {renderRow(header, 0)}
            <FlatList
              data={table.rows.slice(1)}
              keyExtractor={(_, index) => String(index)}
              renderItem={({ item, index }) => renderRow(item, index + 1)}
              nestedScrollEnabled
              windowSize={5}
            />
          </View>
        </ScrollView>
      </View>
      {table.truncated ? (
        <Text style={[styles.note, { color: colors.mutedForeground }]}>{t("Partial preview")}</Text>
      ) : null}
      {cell ? <CellSheet cell={cell} close={() => setCell(null)} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1 },
  grid: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: "hidden" },
  content: { flexGrow: 1 },
  row: { flexDirection: "row", alignItems: "stretch", borderBottomWidth: StyleSheet.hairlineWidth },
  number: {
    width: 40,
    alignSelf: "center",
    textAlign: "center",
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  cell: {
    minHeight: 44,
    flexGrow: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    justifyContent: "center",
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  note: { fontSize: 12, lineHeight: 18, textAlign: "center", paddingTop: 8 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center" },
  sheet: { flex: 1, paddingTop: 16 },
  title: { flex: 1, fontSize: 17, fontWeight: "600" },
  actions: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 18 },
  value: { paddingHorizontal: 20, paddingVertical: 24, paddingBottom: 56 },
});
