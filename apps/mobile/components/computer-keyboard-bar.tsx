import { useRef, useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ComputerKeyboardCommand, ComputerKeyName } from "../lib/computer-keyboard";
import {
  COMPUTER_KEYBOARD_SEED,
  commandsForKeyboardChange,
  nextComputerKeyboardDraft,
  normalizeComputerKeyboardEdit,
} from "../lib/computer-keyboard";
import { useI18n } from "../lib/i18n";
import { useMobileTokens, useResolvedAppearance } from "../lib/native";
import { NativeActionButton } from "./native-action-button";

function keySpecs(t: (message: string) => string): Array<{
  name: ComputerKeyName;
  label: string;
  accessibilityLabel: string;
}> {
  return [
    { name: "Escape", label: "Esc", accessibilityLabel: t("Escape") },
    { name: "Tab", label: "Tab", accessibilityLabel: t("Tab") },
    { name: "ArrowLeft", label: "←", accessibilityLabel: t("Left") },
    { name: "ArrowDown", label: "↓", accessibilityLabel: t("Down") },
    { name: "ArrowUp", label: "↑", accessibilityLabel: t("Up") },
    { name: "ArrowRight", label: "→", accessibilityLabel: t("Right") },
  ];
}

export function ComputerKeyboardBar({
  onCommand,
}: {
  onCommand: (command: ComputerKeyboardCommand) => void;
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const appearance = useResolvedAppearance();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const inputRef = useRef<TextInput>(null);
  const returnAt = useRef(0);
  const [draft, setDraft] = useState(COMPUTER_KEYBOARD_SEED);
  const [open, setOpen] = useState(false);
  const [control, setControl] = useState(false);
  // Native can deliver several edits before React commits the next controlled value.
  const latest = useRef({ draft, control, skipped: 0 });

  function updateDraft(value: string, skipped = 0) {
    latest.current.draft = value;
    latest.current.skipped = skipped;
    setDraft(value);
  }

  function updateControl(value: boolean) {
    latest.current.control = value;
    setControl(value);
  }

  function placeCaretAtEnd() {
    const end = latest.current.draft.length;
    inputRef.current?.setNativeProps({ selection: { start: end, end } });
  }

  function onChangeText(next: string) {
    const previous = latest.current.draft;
    const edit = normalizeComputerKeyboardEdit(previous, next, latest.current.skipped);
    if (!edit.aligned) {
      const end = previous.length;
      inputRef.current?.setNativeProps({ text: previous, selection: { start: end, end } });
      return;
    }
    const latched = latest.current.control;
    const commands = commandsForKeyboardChange(edit.changes, latched);
    if (commands.some((command) => command.type === "key" && command.name === "Return")) {
      returnAt.current = Date.now();
    }
    for (const command of commands) onCommand(command);
    if (latched && commands.length > 0) updateControl(false);
    updateDraft(edit.draft, edit.skipped);
    if (next.length < 1) inputRef.current?.focus();
  }

  function onSubmitEditing() {
    const now = Date.now();
    if (now - returnAt.current < 30) return;
    returnAt.current = now;
    onCommand(
      latest.current.control
        ? { type: "key", name: "Return", control: true }
        : { type: "key", name: "Return" },
    );
    if (latest.current.control) updateControl(false);
    updateDraft(nextComputerKeyboardDraft(`${latest.current.draft}\n`));
  }

  function press(name: ComputerKeyName) {
    onCommand(
      latest.current.control ? { type: "key", name, control: true } : { type: "key", name },
    );
    if (latest.current.control) updateControl(false);
  }

  const keys = keySpecs(t);

  return (
    <View
      style={[
        styles.bar,
        {
          borderTopColor: tokens.border,
          backgroundColor: tokens.background,
          paddingBottom: keyboardVisible ? 8 : Math.max(insets.bottom, 8),
        },
      ]}
    >
      <TextInput
        ref={inputRef}
        value={draft}
        onChangeText={onChangeText}
        onSelectionChange={(event) => {
          const { start, end } = event.nativeEvent.selection;
          if (start >= latest.current.draft.length && end >= latest.current.draft.length) return;
          placeCaretAtEnd();
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onSubmitEditing={onSubmitEditing}
        blurOnSubmit={false}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        keyboardAppearance={appearance}
        accessibilityLabel={t("Computer keyboard")}
        style={styles.input}
      />
      <NativeActionButton
        accessibilityLabel={open ? t("Hide keyboard") : t("Show keyboard")}
        icon={{ ios: "keyboard", android: "keypad-outline" }}
        size="compact"
        prominence="secondary"
        fill
        selected={open}
        onPress={() => (open ? inputRef.current?.blur() : inputRef.current?.focus())}
        style={styles.toggle}
      />
      {keys.slice(0, 2).map((key) => (
        <NativeActionButton
          key={key.name}
          label={key.label}
          accessibilityLabel={key.accessibilityLabel}
          size="compact"
          prominence="secondary"
          fill
          onPress={() => press(key.name)}
          style={styles.key}
        />
      ))}
      <NativeActionButton
        label="Ctrl"
        accessibilityLabel={t("Control")}
        size="compact"
        prominence="secondary"
        fill
        selected={control}
        onPress={() => updateControl(!latest.current.control)}
        style={styles.key}
      />
      {keys.slice(2).map((key) => (
        <NativeActionButton
          key={key.name}
          label={key.label}
          accessibilityLabel={key.accessibilityLabel}
          size="compact"
          prominence="secondary"
          fill
          onPress={() => press(key.name)}
          style={styles.key}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderTopWidth: 1,
    paddingHorizontal: 8,
    paddingTop: 8,
  },
  input: {
    position: "absolute",
    width: 1,
    height: 1,
    opacity: 0.02,
    bottom: 0,
    left: 0,
  },
  toggle: { width: 40 },
  key: { flex: 1, minWidth: 0 },
});
