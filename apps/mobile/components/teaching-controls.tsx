import { useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { native, useMobileTokens } from "../lib/native";
import type { TeachingState } from "../lib/use-computer-teaching";
import { NativeActionButton } from "./native-action-button";
import { SettingsGroup, SettingsRow } from "./settings-group";

export function RecordingLabel({ expiresAt }: { expiresAt: string | null }) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  const seconds = expiresAt ? Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000)) : 0;
  return (
    <Text
      style={{
        color: tokens.destructive,
        fontSize: 15,
        fontWeight: "600",
        fontVariant: ["tabular-nums"],
      }}
      numberOfLines={1}
    >
      {t("Recording")}
      {expiresAt ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : ""}
    </Text>
  );
}

export function TeachingRetry({ state }: { state: TeachingState }) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 12 }}>
      <Text accessibilityRole="alert" style={{ flex: 1, color: tokens.destructive }}>
        {state.error}
      </Text>
      <NativeActionButton label={t("Retry")} prominence="secondary" onPress={state.refresh} />
    </View>
  );
}

export function StopTeaching({ state }: { state: TeachingState }) {
  const { t } = useI18n();
  return (
    <NativeActionButton
      label={t("Stop teaching")}
      disabled={!!state.error}
      busy={state.busy}
      fill={false}
      prominence="destructive"
      onPress={() => void state.change()}
    />
  );
}

export function TeachingControls({
  state,
  expanded,
  setExpanded,
  boot,
  disabled,
  onOpen,
  onEdit,
}: {
  state: TeachingState;
  expanded: boolean;
  setExpanded: (next: boolean) => void;
  boot: boolean;
  disabled: boolean;
  onOpen: () => void;
  onEdit: (id: string) => void;
}) {
  const { t } = useI18n();
  const [goal, setGoal] = useState("");
  const [showAll, setShowAll] = useState(false);
  const { recording, error, busy } = state;
  const skills = state.rows.filter((row) => row.status !== "recording");
  useEffect(() => {
    if (recording) setGoal("");
  }, [recording]);
  if (!state.checked && !error) return null;
  return (
    <View style={{ gap: 14, marginTop: 16 }}>
      {error ? (
        <TeachingRetry state={state} />
      ) : recording ? (
        <SettingsGroup>
          <SettingsRow
            accessibilityRole="button"
            title={recording.goal}
            detail={t("Continue teaching")}
            disabled={disabled || busy}
            chevron="right"
            onPress={onOpen}
          />
        </SettingsGroup>
      ) : expanded ? (
        <View style={{ gap: 12 }}>
          <Text style={{ fontSize: 20, fontWeight: "600", color: native.label }}>
            {t("Teach a task")}
          </Text>
          <TextInput
            value={goal}
            onChangeText={setGoal}
            autoFocus
            multiline
            editable={!busy}
            maxLength={4000}
            placeholder={t("What result will you demonstrate?")}
            accessibilityLabel={t("What result will you demonstrate?")}
            placeholderTextColor={native.secondaryLabel}
            style={{
              color: native.label,
              backgroundColor: native.fill,
              borderRadius: 12,
              padding: 14,
              minHeight: 84,
              maxHeight: 156,
              fontSize: 16,
              textAlignVertical: "top",
            }}
          />
          <Text style={{ color: native.secondaryLabel, fontSize: 13 }}>
            {t("Recording stops this Bot’s running tasks. Use protected input for passwords.")}
          </Text>
          <View
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <NativeActionButton
              label={t("Cancel")}
              disabled={busy}
              prominence="plain"
              onPress={() => setExpanded(false)}
            />
            <NativeActionButton
              label={t("Start recording")}
              busy={busy}
              disabled={disabled || !goal.trim()}
              fill={false}
              onPress={() => void state.change(goal, boot)}
            />
          </View>
        </View>
      ) : (
        <NativeActionButton
          label={t("Teach a task")}
          prominence="secondary"
          fill
          disabled={disabled || busy}
          onPress={() => setExpanded(true)}
        />
      )}
      {!expanded && !recording && !error && skills.length > 0 ? (
        <SettingsGroup label={t("Taught skills")}>
          {(showAll ? skills : skills.slice(0, 3)).map((row) => (
            <SettingsRow
              key={row.id}
              accessibilityRole="button"
              title={row.name || row.goal}
              value={
                row.status === "saved"
                  ? t("Saved")
                  : row.status === "draft"
                    ? t("Draft")
                    : t("Preparing…")
              }
              disabled={busy}
              chevron="right"
              onPress={() => onEdit(row.id)}
            />
          ))}
          {!showAll && skills.length > 3 ? (
            <SettingsRow
              title={t("Show all")}
              accessibilityRole="button"
              onPress={() => setShowAll(true)}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
    </View>
  );
}

export function ProtectedTeachingInput({ state }: { state: TeachingState }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 6,
      }}
    >
      <TextInput
        secureTextEntry
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        value={text}
        onChangeText={setText}
        accessibilityLabel={t("Protected input")}
        placeholder={t("Protected input")}
        placeholderTextColor={native.secondaryLabel}
        style={{
          flex: 1,
          fontSize: 16,
          color: native.label,
          backgroundColor: native.fill,
          borderRadius: 10,
          padding: 10,
        }}
      />
      <NativeActionButton
        label={t("Send")}
        disabled={!text || state.busy}
        fill={false}
        onPress={() => {
          if (!text) return;
          void state.input({ kind: "clipboard", payload: { text, sensitive: true } });
          setText("");
        }}
      />
    </View>
  );
}
