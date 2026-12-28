import {
  Button,
  Host,
  HStack,
  Image,
  List,
  NavigationStack,
  Section,
  Spacer,
  Text,
  Toolbar,
  ToolbarItem,
  useNativeState,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityAddTraits,
  buttonStyle,
  disabled as disable,
  font,
  foregroundStyle,
  frame,
  listStyle,
  navigationBarTitleDisplayMode,
  navigationTitle,
  padding,
  searchable,
} from "@expo/ui/swift-ui/modifiers";
import type { ModelPickerItem } from "@rakazo/core";
import { modelPickerRows } from "@rakazo/core";
import { useState } from "react";
import { Modal } from "react-native";
import { useI18n } from "../lib/i18n";
import { useMobileTokens, useResolvedAppearance } from "../lib/native";
import { MenuPicker } from "./menu-picker";
import type { ModelPickerProps, ModelPickerSheetProps } from "./model-picker-state";
import { mobilePickerItems, useModelPickerSheet } from "./model-picker-state";

export function ModelPicker(props: ModelPickerProps) {
  const { label, value, disabled, displayValue, onChange } = props;
  const models = mobilePickerItems(props);
  const [open, setOpen] = useState(false);
  const scheme = useResolvedAppearance();
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const rows = modelPickerRows(models, value, "", false);
  const current = displayValue ?? models.find((item) => item.id === value)?.label ?? "";
  if (
    models.length &&
    !rows.searchable &&
    !models.some((item) => item.disabled) &&
    new Set(models.map((item) => item.label)).size === models.length
  ) {
    return (
      <MenuPicker
        fullWidth
        label={label}
        choices={rows.visible.map((item) => ({
          key: item.id,
          label: item.fixed
            ? item.label
            : `${item.label} · ${item.releaseDate ?? t("Release date unknown")}`,
        }))}
        displayValue={current}
        value={value}
        disabled={disabled}
        onChange={(id) => {
          if (id !== value) onChange(id);
        }}
      />
    );
  }
  return (
    <>
      <Host
        matchContents={{ vertical: true }}
        style={{ alignSelf: "stretch" }}
        colorScheme={scheme}
      >
        <Button
          modifiers={[buttonStyle("plain"), disable(!!disabled)]}
          onPress={() => setOpen(true)}
        >
          <HStack spacing={10} modifiers={[frame({ minHeight: 52 }), padding({ horizontal: 16 })]}>
            <Text>{label}</Text>
            <Spacer />
            <Text modifiers={[foregroundStyle(tokens.mutedForeground)]}>{current}</Text>
            <Image systemName="chevron.up.chevron.down" />
          </HStack>
        </Button>
      </Host>
      {open ? <ModelPickerSheet {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function ModelPickerSheet(props: ModelPickerSheetProps) {
  const { label, value, disabled, onClose } = props;
  const { t } = useI18n();
  const scheme = useResolvedAppearance();
  const tokens = useMobileTokens();
  const search = useNativeState("");
  const { visible, firstUndated, canExpand, searching, setQuery, expanded, setExpanded, choose } =
    useModelPickerSheet(props);
  const boundary = firstUndated ? visible.indexOf(firstUndated) : visible.length;
  const detail = [font({ size: 13 }), foregroundStyle(tokens.mutedForeground)];
  function row(item: ModelPickerItem) {
    const selected = item.id === value;
    const id = item.modelId ?? item.id;
    return (
      <Button
        key={item.id}
        onPress={() => choose(item)}
        modifiers={[
          buttonStyle("plain"),
          disable(!!disabled || !!item.disabled),
          ...(selected ? [accessibilityAddTraits(["isSelected"])] : []),
        ]}
      >
        <HStack spacing={10} modifiers={[frame({ minHeight: 44 })]}>
          <VStack alignment="leading" spacing={3}>
            <Text>{item.label}</Text>
            {!item.fixed && id !== item.label ? <Text modifiers={detail}>{id}</Text> : null}
          </VStack>
          <Spacer />
          {item.releaseDate ? <Text modifiers={detail}>{item.releaseDate}</Text> : null}
          {selected ? <Image systemName="checkmark" /> : null}
        </HStack>
      </Button>
    );
  }
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <Host style={{ flex: 1 }} colorScheme={scheme} seedColor={tokens.foreground}>
        <NavigationStack>
          <Toolbar>
            <List
              modifiers={[
                navigationTitle(label),
                navigationBarTitleDisplayMode("inline"),
                listStyle("insetGrouped"),
                searchable(search, { prompt: t("Search models"), onChange: setQuery }),
              ]}
            >
              {boundary > 0 ? (
                <Section>
                  <List.ForEach>{visible.slice(0, boundary).map(row)}</List.ForEach>
                </Section>
              ) : null}
              {firstUndated ? (
                <Section title={t("Release date unknown")}>
                  <List.ForEach>{visible.slice(boundary).map(row)}</List.ForEach>
                </Section>
              ) : null}
              {!visible.length ? <Text>{t("No matching models")}</Text> : null}
              {canExpand && !searching ? (
                <Button
                  label={expanded ? t("Show less") : t("Show more")}
                  onPress={() => setExpanded(!expanded)}
                />
              ) : null}
            </List>
            <Toolbar.Content>
              <ToolbarItem placement="cancellationAction">
                <Button label={t("Cancel")} onPress={onClose} />
              </ToolbarItem>
            </Toolbar.Content>
          </Toolbar>
        </NavigationStack>
      </Host>
    </Modal>
  );
}
